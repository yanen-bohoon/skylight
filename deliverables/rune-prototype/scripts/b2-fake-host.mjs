// B2 fake Host for Rune session-model / split-pane evidence.
// Implements the minimal Host surface Rune consumes: /rpc (host.status, sessions.*),
// /events (WebSocket), /serialLog/stream (WebSocket snapshot + data), plus the
// legacy isolated discovery marker/files so the real Rune binary can attach.
// Usage: node b2-fake-host.mjs --home <dir> --instance <name>
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

import { sshFixture } from './b4-ssh-fixture.mjs';
import { flashFixture } from './b5-flash-fixture.mjs';
const args = process.argv.slice(2);
const arg = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const home = arg('--home');
const instance = arg('--instance') || 'b2fake';
if (!home) throw new Error('usage: b2-fake-host.mjs --home <dir> --instance <name>');
const dir = join(home, 'skylight');
mkdirSync(dir, { recursive: true });
const actionsLog = join(home, 'actions.log');
const token = randomBytes(32).toString('base64url');
const suffix = token.replace(/[^0-9a-z]/gi, '').slice(0, 8).toLowerCase();

const sessions = [
  { id: 'A', sessionType: 'serial', name: '板卡 A', project: 'demo', path: 'COM7', baudRate: 115200, state: 'open', presence: 'online', active: true, unread: false },
  { id: 'B', sessionType: 'serial', name: '板卡 B', project: 'demo', path: 'COM11', baudRate: 921600, state: 'open', presence: 'online', active: false, unread: false },
  { id: 'S', sessionType: 'ssh', name: '远端 shell', project: 'hardware', path: 'user@192.0.2.10', baudRate: 0, state: 'error', presence: 'offline', active: false, unread: false },
];
const logs = new Map([
  ['A', Array.from({ length: 30 }, (_, i) => `A boot ${i + 1}`)],
  ['B', Array.from({ length: 12 }, (_, i) => `B boot ${i + 1}`)],
]);
let tick = 0;
// B3 only. In-memory loopback, no transport or hardware modules.
let rxBytes = Buffer.from('\x1b[?1049h\x1b[2J\x1b[HRune B3   FAKE-RX\r\n');


const eventClients = new Set();
const logClients = new Map(); // sessionId -> Set<ws>

// B5: log entries may be plain strings (B2-B4) or `{text, source, kind}` objects (flash/agent).
function logRow(entry, seq) {
  if (typeof entry === 'string') return { seq, text: entry };
  return {
    seq,
    text: String(entry.text ?? ''),
    ...(entry.source ? { source: String(entry.source) } : {}),
    ...(entry.kind ? { kind: String(entry.kind) } : {}),
  };
}
function pushLog(sessionId, entry) {
  const lines = logs.get(sessionId);
  if (!lines) return;
  lines.push(entry);
  const frame = JSON.stringify({ type: 'data', lines: [logRow(entry, lines.length)] });
  for (const ws of logClients.get(sessionId) || []) {
    if (ws.readyState === 1) ws.send(frame);
  }
}

function record(entry) {
  appendFileSync(actionsLog, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}
function activeId() { return sessions.find((s) => s.active)?.id ?? null; }
function setActive(id) {
  for (const s of sessions) s.active = s.id === id;
}
function publicSessions() {
  return sessions.map((s) => ({ ...s, openedAt: 1700000000000 }));
}
function broadcast(type, data) {
  const frame = JSON.stringify({ type, ...data, at: Date.now() });
  for (const ws of eventClients) {
    if (ws.readyState === 1) ws.send(frame);
  }
}
function sendReply(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });

const ssh = args.includes('--ssh-loopback') ? sshFixture({sessions,setActive,broadcast,record,ok,fail}) : null;
const flash = args.includes('--flash-fixture') ? flashFixture({sessions,pushLog,record,broadcast}) : null;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    sendReply(res, 200, { ok: true, pid: process.pid, protocol: 3, devSessionModelVersion: 1, state: 'running' });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/rpc') {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const header = req.headers['x-skylight-token'];
      if (header !== token) { sendReply(res, 200, fail('host/unauthorized', 'bad token')); return; }
      let body;
      try { body = JSON.parse(raw); } catch { sendReply(res, 200, fail('host/internal', 'bad json')); return; }
      const { action, params = {} } = body;
      const operationIdHeader = req.headers['x-skylight-operation-id'];
      record({
        action: String(action),
        params: params.password === undefined ? params : {...params,password:'[redacted]'},
        ...(operationIdHeader ? { operationId: String(operationIdHeader) } : {}),
      });
      if (flash && action === 'serial.flash') {
        void flash.handleFlashRequest({ req, res, headers: req.headers, body, sendReply });
        return;
      }
      if (ssh && action.startsWith('ssh.')) {
        void ssh.rpc(action,params,body.client).then(result => sendReply(res,200,result));
        return;
      }
      if (args.includes('--serial-loopback') && action.startsWith('serial.')) {
        const reply = value => sendReply(res, 200, ok(value));
        if (action === 'serial.open' && params.path === 'FAKE-RX' && !logs.has('T')) {
          const session = { ...sessions[0], id:'T', name:'Loopback', path:params.path, baudRate:params.baudRate };
          sessions.push(session);
          setActive('T');
          logs.set('T',['FAKE-RX online']);
          broadcast('session.opened',{session});
          broadcast('session.active',{activeSessionId:'T',unreadCleared:[]});
          return reply({session});
        }
        if (params.devSessionId !== 'T' || !sessions.some(s=>s.id==='T')) return sendReply(res,200,fail('session/not-found','fake only'));
        const lines = logs.get('T');
        if (action === 'serial.write') {
          const bytes = Buffer.from(params.data,params.encoding);
          rxBytes = Buffer.concat([rxBytes,bytes]);
          const text = 'RX  '+bytes.toString().trim()+'  ['+bytes.toString('hex')+']';
          lines.push(text);
          for (const ws of logClients.get('T')||[]) ws.send(JSON.stringify({type:'data',lines:[{seq:lines.length,text}]}));
          return reply({sessionId:'T',bytesWritten:bytes.length});
        }
        if (action==='serial.raw.read') {
          const byteOffset=params.byteOffset;
          const bytes=rxBytes.subarray(byteOffset,byteOffset+params.maxBytes);
          return reply({byteOffset,bytes:bytes.toString('base64'),nextOffset:byteOffset+bytes.length,lostBytes:0});
        }
        if (action==='serial.wait') return reply({event:'online'});
        if (['serial.read','serial.snapshot'].includes(action)) return reply({lines:lines.map(text=>({text}))});
      }
      if (action === 'host.status') {
        sendReply(res, 200, ok({ host: { state: 'running', version: '0.4.0-b2-fake' }, sessions: publicSessions() }));
        return;
      }
      if (action === 'sessions.list') {
        sendReply(res, 200, ok({ projectKey: null, sessions: publicSessions() }));
        return;
      }
      if (action === 'sessions.get') {
        const session = sessions.find((s) => s.id === params.devSessionId);
        sendReply(res, 200, session ? ok({ session: { ...session } }) : fail('session/not-found', `no session ${params.devSessionId}`));
        return;
      }
      if (action === 'sessions.activate') {
        const target = params.devSessionId;
        if (typeof target !== 'string' || target.trim() === '') {
          sendReply(res, 200, fail('session/validation-failed', 'devSessionId must be a non-empty string'));
          return;
        }
        if (!sessions.some((s) => s.id === target)) {
          sendReply(res, 200, fail('session/not-found', `no session ${target}`));
          return;
        }
        setActive(target);
        broadcast('session.active', { activeSessionId: target, unreadCleared: [] });
        sendReply(res, 200, ok({ activeSessionId: target, unreadCleared: [] }));
        return;
      }
      if (action === 'sessions.rename') {
        const session = sessions.find((s) => s.id === params.devSessionId);
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        if (!session || name.length < 1 || name.length > 40) {
          sendReply(res, 200, fail('session/validation-failed', 'name/not-found'));
          return;
        }
        session.name = name;
        broadcast('session.renamed', { session: { ...session } });
        sendReply(res, 200, ok({ session: { ...session } }));
        return;
      }
      if (action === 'sessions.close') {
        const index = sessions.findIndex((s) => s.id === params.devSessionId);
        if (index < 0) { sendReply(res, 200, fail('session/not-found', 'no session')); return; }
        const [removed] = sessions.splice(index, 1);
        logs.delete(removed.id);
        broadcast('session.closed', { id: removed.id });
        if (removed.active && sessions.length > 0) {
          setActive(sessions[0].id);
          broadcast('session.active', { activeSessionId: sessions[0].id, unreadCleared: [] });
        }
        sendReply(res, 200, ok({ sessionId: removed.id, closed: true }));
        return;
      }
      if (action === 'sessions.retry') {
        const session = sessions.find((s) => s.id === params.devSessionId);
        if (!session) { sendReply(res, 200, fail('session/not-found', 'no session')); return; }
        if (session.state !== 'error') { sendReply(res, 200, fail('session/validation-failed', 'not error')); return; }
        session.state = 'open';
        session.presence = 'online';
        broadcast('session.opened', { session: { ...session } });
        sendReply(res, 200, ok({ session: { ...session } }));
        return;
      }
      if (action === 'host.shutdown') {
        sendReply(res, 200, ok({ accepted: true, total: 0 }));
        setTimeout(() => { server.close(); process.exit(0); }, 150);
        return;
      }
      sendReply(res, 200, fail('host/internal', `unsupported ${action}`));
    });
    return;
  }
  sendReply(res, 404, { error: 'not found' });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const queryToken = url.searchParams.get('token');
  if (queryToken !== token) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (ssh && url.pathname === '/serialLog/ssh/terminal/stream') {
      ssh.attach(ws,url.searchParams);
      return;
    }
    if (url.pathname === '/events') {
      eventClients.add(ws);
      ws.on('close', () => eventClients.delete(ws));
      ws.send(JSON.stringify({ type: 'sessions.reset', sessions: publicSessions(), at: Date.now() }));
      return;
    }
    if (url.pathname === '/serialLog/stream') {
      const sessionId = url.searchParams.get('devSessionId');
      const lines = logs.get(sessionId) || [];
      const set = logClients.get(sessionId) || new Set();
      logClients.set(sessionId, set);
      set.add(ws);
      ws.on('close', () => set.delete(ws));
      ws.send(JSON.stringify({
        type: 'snapshot',
        lines: lines.map((entry, index) => logRow(entry, index + 1)),
        streamSeq: lines.length,
        streamLines: lines.length,
        streamDroppedLines: 0,
      }));
      return;
    }
    ws.close();
  });
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const discovery = {
    v: 1,
    pid: process.pid,
    url,
    token,
    startedAt: 1700000000000,
    protocol: 3,
    devSessionModelVersion: 1,
    lock: join(dir, 'host.lock.json'),
  };
  writeFileSync(join(dir, `host-${process.pid}-${suffix}.json`), JSON.stringify(discovery));
  writeFileSync(join(dir, 'host.lock.json'), JSON.stringify({ v: 1, pid: process.pid, discoveryFile: join(dir, `host-${process.pid}-${suffix}.json`) }));
  writeFileSync(join(home, '.host-isolated.json'), JSON.stringify({
    tool: 'host-isolated.ps1',
    instance,
    hostHome: home,
    hostEntry: 'b2-fake-host.mjs',
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }));
  const streaming = (id) => {
    const session = sessions.find((s) => s.id === id);
    return session !== undefined && session.state === 'open' && session.presence === 'online';
  };
  setInterval(() => {
    if (sessions.find((s) => s.id === 'A')) {
      tick += 1;
      // B5: a suspended/offline session has handed the port to esptool or lost the device.
      if (streaming('A')) pushLog('A', `A tick ${tick}`);
    }
    if (tick % 2 === 0 && sessions.find((s) => s.id === 'B')) {
      if (streaming('B')) pushLog('B', `B tick ${tick}`);
    }
  }, 400).unref();
  // P2 双栏洪泛模拟（仅显式传 --flood-session；默认行为不变）。
  const floodSession = arg('--flood-session');
  if (floodSession) {
    const floodLines = Math.max(1, Number(arg('--flood-lines') || 20));
    const floodEvery = Math.max(5, Number(arg('--flood-every-ms') || 100));
    let floodTick = 0;
    setInterval(() => {
      if (!streaming(floodSession)) return;
      for (let i = 0; i < floodLines; i += 1) {
        floodTick += 1;
        pushLog(floodSession, `${floodSession} flood ${floodTick} ${'x'.repeat(96)}`);
      }
    }, floodEvery).unref();
  }
  process.stdout.write(`B2_FAKE_HOST pid=${process.pid} url=${url} home=${home} instance=${instance}\n`);
});
