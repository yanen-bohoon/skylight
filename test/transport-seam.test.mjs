import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  ACTION_LIST,
  ACTION_NAMES,
  ENDPOINTS,
  EVENT_FRAME_KEYS,
  EVENT_FRAME_VERSION,
  RESET_EVENT_NAME,
  TOKEN_HEADER,
  TOKEN_QUERY,
} from '../host/protocol.js';
import { createTransportSeam, frozenAction, PORT_LIST_ACTION } from '../client-src/lib/transport.js';
import { createHostBridge } from './transport-bridge-harness.mjs';

/**
 * U23 传输接缝：冻结契约（a00db21）§4.1 信封、§4.5 首帧与 `since`、§4.8
 * 「私有快通道边界」。三条断言各盯一个能力，穿的是**接缝**而不是实现里的中间
 * 变量：换实现（壳主进程转发 / 直连 HTTP）这三条仍必须成立。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEAM_SOURCES = Object.freeze({
  'client-src/lib/transport.js': readFileSync(path.join(ROOT, 'client-src/lib/transport.js'), 'utf8'),
  'test/transport-bridge-harness.mjs': readFileSync(path.join(ROOT, 'test/transport-bridge-harness.mjs'), 'utf8'),
});

/**
 * 真 HTTP + 真 WS 的回环主机：只实现 §4.1 的四条与 §4.5 的首帧规则。接缝两侧都跑在
 * 它上面，所以「信封对不对」「since 取没取 head」由服务端亲眼判定。
 */
async function startHost() {
  const seen = { rpc: [], events: [], stream: [], unauthorized: 0 };
  // 主机的「当前头」：`seq` 每个运行期从 1 单调递增（§4.5 规则 1），进程重启就从头来过。
  // 测试可以把它拨回去，模拟一次重启（head 100 → 3）。
  const horizon = { head: 7 };
  const reply = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === ENDPOINTS.HEALTH) {
      reply(res, 200, { ok: true, pid: 1, state: 'running', protocol: 2 });
      return;
    }
    if (url.pathname !== ENDPOINTS.RPC) {
      reply(res, 404, { ok: false, error: { code: 'host/not-found', message: `no ${url.pathname}` } });
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.headers[TOKEN_HEADER] !== 'root-token') {
        seen.unauthorized += 1;
        reply(res, 401, { ok: false, error: { code: 'host/unauthorized', message: 'token rejected' } });
        return;
      }
      const envelope = JSON.parse(body);
      seen.rpc.push(envelope);
      if (envelope.action === 'sessions.list') {
        reply(res, 200, { ok: true, value: { sessions: [], projectKey: 'p' } });
        return;
      }
      if (envelope.action === 'serial.open') {
        reply(res, 400, { ok: false, error: { code: 'port/busy', message: 'COM3 is busy' } });
        return;
      }
      reply(res, 500, { ok: false, error: { code: 'host/internal', message: `boom ${envelope.action}` } });
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.searchParams.get(TOKEN_QUERY) !== 'root-token') {
      seen.unauthorized += 1;
      ws.close(4401, 'host/unauthorized');
      return;
    }
    if (url.pathname === ENDPOINTS.EVENTS) {
      seen.events.push(Object.fromEntries(url.searchParams));
      // §4.5 规则 2：首帧恒为 sessions.reset，带全量会话与**当前** head。
      ws.send(JSON.stringify({
        v: EVENT_FRAME_VERSION,
        seq: horizon.head,
        at: 1,
        type: RESET_EVENT_NAME,
        data: { sessions: [], projectKey: 'p', head: horizon.head },
      }));
      ws.send(JSON.stringify({
        v: EVENT_FRAME_VERSION,
        seq: horizon.head + 1,
        at: 2,
        type: 'session.opened',
        data: { session: { id: 's1' } },
      }));
      return;
    }
    seen.stream.push(Object.fromEntries(url.searchParams));
    ws.send(JSON.stringify({ type: 'ready', sessionId: url.searchParams.get('sessionId') }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'root-token',
    seen,
    horizon,
    openSockets: () => wss.clients.size,
    async stop() {
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      await new Promise(resolve => server.close(resolve));
    },
  };
}

/** 接缝：`{url, token}` 交给它之后，模型只看得见 `rpc` / `events` / `stream`。 */
function seamOf(discovery) {
  const seam = createTransportSeam(createHostBridge());
  seam.connect(discovery);
  return seam;
}

/** 等这一条连接上的第一帧（事件面：应为 sessions.reset）。 */
function firstFrame(connection) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no frame within 2s')), 2000);
    connection.socket.addEventListener('message', (event) => {
      clearTimeout(timer);
      resolve(JSON.parse(event.data));
    });
  });
}

/** 等到主机真的见了 N 条数据面订阅：WS 握手是异步的，等服务端记账再断言才不是碰运气。 */
async function waitFor(check, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('rpc: envelope and failure mapping match §4.1', async () => {
  const host = await startHost();
  try {
    const seam = seamOf({ url: host.baseUrl, token: host.token });

    assert.deepEqual(await seam.rpc('sessions.list', { projectKey: 'p' }), {
      ok: true,
      value: { sessions: [], projectKey: 'p' },
    });
    // 请求信封逐键核对（§4.1）：`{action, params, client}`，不许带旧写法的 `channel`/`endpoint`。
    const sent = host.seen.rpc.at(-1);
    assert.deepEqual(Object.keys(sent).sort(), ['action', 'client', 'params']);
    assert.equal(sent.action, 'sessions.list');
    assert.deepEqual(sent.params, { projectKey: 'p' });
    assert.equal(sent.client.kind, 'shell', 'the root token is the shell token, so client.kind is shell');

    // 400 领域失败：码与文案原样回来，不许在接缝里改写成第二个码。
    assert.deepEqual(await seam.rpc('serial.open', { path: 'COM3' }), {
      ok: false,
      error: { code: 'port/busy', message: 'COM3 is busy' },
    });
    // 500 主机内部异常同样落进同一个失败信封：调用方只认 `ok === false` + `error.code`。
    const internal = await seam.rpc('host.status', {});
    assert.equal(internal.ok, false);
    assert.equal(internal.error.code, 'host/internal');

    // 401 令牌不对：§4.1 写死 host/unauthorized，且不许抛异常逃出接缝。
    const rejected = seamOf({ url: host.baseUrl, token: 'wrong' });
    const denied = await rejected.rpc('sessions.list', {});
    assert.deepEqual(denied, { ok: false, error: { code: 'host/unauthorized', message: 'token rejected' } });
    assert.equal(host.seen.unauthorized, 1);
    // 主机连不上时也必须是同一个失败信封，而不是一条没人捕获的 rejection。
    const down = seamOf({ url: 'http://127.0.0.1:1', token: host.token });
    const unreachable = await down.rpc('host.status', {});
    assert.equal(unreachable.ok, false);
    assert.equal(typeof unreachable.error.code, 'string');
    assert.equal(typeof unreachable.error.message, 'string');
  } finally {
    await host.stop();
  }
});

test('events: first frame is sessions.reset and since is remembered from head', async () => {
  const host = await startHost();
  try {
    const seam = seamOf({ url: host.baseUrl, token: host.token });

    const first = seam.events();
    const firstFrameOf = await firstFrame(first);
    // §4.5 规则 2：连接建立后第一条必是 sessions.reset，带全量会话与 head。
    assert.equal(firstFrameOf.type, RESET_EVENT_NAME);
    assert.deepEqual(Object.keys(firstFrameOf).sort(), [...EVENT_FRAME_KEYS].sort());
    assert.equal(firstFrameOf.data.head, 7);
    // §4.8 启动序列第 5 步：首次订阅 since=0。
    assert.equal(host.seen.events.at(-1).since, '0');
    // 接缝把 reset 解析成 promise：壳用它判断"启动完成"，不必自己扫帧。
    assert.equal((await first.reset).type, RESET_EVENT_NAME);

    // 接缝自己记 since：第二次订阅（断线重连）从上一帧的 seq 续接，而不是又回到 0。
    const second = seam.events();
    await firstFrame(second);
    assert.equal(seam.since(), 8, 'the cursor follows every event the host sends');
    assert.equal(host.seen.events.at(-1).since, '8', 'reconnect must resume from the last head');

    // 显式 since 优先：调用方拿着一份更靠后的游标时以它为准。
    const third = seam.events({ since: 11 });
    await firstFrame(third);
    assert.equal(host.seen.events.at(-1).since, '11');
    first.close();
    second.close();
    third.close();
  } finally {
    await host.stop();
  }
});

test('events: since follows the reset head when the host restarts', async () => {
  const host = await startHost();
  try {
    const seam = seamOf({ url: host.baseUrl, token: host.token });

    // 第一次连接：主机跑到 head 100，seq 已经走到 101。
    host.horizon.head = 100;
    const first = seam.events();
    await firstFrame(first);
    assert.equal(seam.since(), 101, 'a live event advances the cursor by its seq');

    // 主机重启：seq 从 1 重来，当前 head 只有 3（§4.5 规则 1、2）。`since` 若只会取 max，
    // 就会永远停在 101，之后每一次订阅都被服务端当成"越过头部"而只发 reset——重放能力
    // 就此丢失，而界面上看不出任何异常。
    host.horizon.head = 3;
    const second = seam.events();
    await firstFrame(second);
    assert.equal(seam.since(), 4, 'a reset replaces the cursor with its own head, not the larger one');

    // 重连必须发 4（新进程 head+1），而不是 101。
    const third = seam.events();
    await firstFrame(third);
    assert.equal(host.seen.events.at(-1).since, '4', 'reconnect resumes from the restarted host, never ahead of it');
    assert.ok(
      Number(host.seen.events.at(-1).since) < 101,
      'sending the pre-restart cursor would make every subscription expire into reset-only',
    );

    first.close();
    second.close();
    third.close();
  } finally {
    await host.stop();
  }
});

test('stream: one connection per sessionId, no all-sessions stream', async () => {
  const host = await startHost();
  try {
    const seam = seamOf({ url: host.baseUrl, token: host.token });

    const one = seam.stream('s1');
    const other = seam.stream('s2');
    assert.equal(seam.stream('s1'), one, 'the same sessionId keeps its one carrier');
    assert.notEqual(one, other, 'each sessionId gets its own carrier');
    await waitFor(() => host.seen.stream.length === 2, 'two data-plane subscriptions');
    assert.equal(host.openSockets(), 2, '§4.8: one connection per session');
    assert.deepEqual(host.seen.stream.map(query => query.sessionId).sort(), ['s1', 's2'],
      'every data-plane subscription carries its sessionId');
    // 「不许开一条全量日志连接」：没有 sessionId 的订阅在接缝处就被拒，连不到主机。
    assert.throws(() => seam.stream(), /sessionId/);
    assert.throws(() => seam.stream(''), /sessionId/);
    assert.equal(host.seen.stream.length, 2, 'a rejected subscription never reached the host');

    // 关掉一条之后同会话再取会重新开一条（断线重连重新 snapshot 基线）。
    one.close();
    await waitFor(() => host.openSockets() === 1, 'the closed carrier to leave the host');
    const reopened = seam.stream('s1');
    assert.notEqual(reopened, one);
    await waitFor(() => host.seen.stream.length === 3, 'the reopened subscription');
    other.close();
    reopened.close();
  } finally {
    await host.stop();
  }
});

test('port list: the seam asks for the frozen action by name, not by position', () => {
  // §4.4 F 的 `ports.list` 是这张卡在动作面里唯一要用的名字。按位置取（`RETIRED[0]`）会在
  // 常量表扩容或重排时静默指向另一个动作——那种错不会红，只会让端口列表变成别人的回包。
  assert.equal(PORT_LIST_ACTION, 'ports.list', 'the port list must name ports.list exactly');
  assert.ok(ACTION_LIST.includes(PORT_LIST_ACTION), 'and it must be one of the 39 frozen actions');

  // 「按名字」的证据：代码里不许再出现"按族表下标取动作"的写法。只看代码——注释里提到
  // `RETIRED[0]` 正是在说明为什么要避免它。
  const source = SEAM_SOURCES['client-src/lib/transport.js']
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.ok(
    !/(RETIRED|HOST|SESSIONS|SERIAL|SSH|LOGS)\s*\[\s*[0-9]+\s*\]/.test(source),
    'no action may be picked by its index in a family array (§4.4 order is not a contract)',
  );

  // 族表重排不该改变结果：把 RETIRED 倒过来，按名字挑到的仍是同一个动作。
  assert.equal(
    [...ACTION_NAMES.RETIRED].reverse().find(name => name.startsWith('ports') && name.endsWith('.list')),
    'ports.list',
    'the name survives a reordered family',
  );
  // 表里没有的名字当场炸，而不是变成一次静默的错误回包。
  assert.throws(() => frozenAction('ports.list.of-nothing'), /not in the frozen action table/);
});

test('transport seam cites the frozen contract and shares its constants', () => {
  for (const [file, source] of Object.entries(SEAM_SOURCES)) {
    assert.ok(
      source.includes("from '../host/protocol.js'") || source.includes("from '../../host/protocol.js'"),
      `${file} must take action/event names and endpoints from host/protocol.js`,
    );
    // 流路径只有 host/stream-paths.js 一个来源（由 protocol.js 转出）：接缝不许再抄。
    assert.ok(!source.includes("'/serialLog/"), `${file} must not restate a stream path literal`);
    assert.ok(source.includes('§4.1'), `${file} must cite §4.1 where the envelope is built`);
    assert.ok(source.includes('§4.8'), `${file} must cite §4.8 where one-connection-per-session is stated`);
    assert.ok(!/['"]https?:\/\/localhost/.test(source), `${file} talks to the loopback address only (§4.1)`);
  }
});
