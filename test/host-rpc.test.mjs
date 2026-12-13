import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Never touch the live plugin discovery file when apply() starts the CLI bridge.
process.env.DSH_SERIAL_CLI_DISCOVERY_FILE = path.join(os.tmpdir(), `dsh-serial-log-cli-test-${process.pid}-host-rpc.test.json`);
process.on('exit', () => { try { fs.rmSync(process.env.DSH_SERIAL_CLI_DISCOVERY_FILE, { force: true }); } catch {} });

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSerialLogFetchHandler,
  createSerialLogRpcHandler,
} from '../host/rpc.js';
import { UNCATEGORIZED_PROJECT_KEY, resolveScope } from '../host/project-scope.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';

const PORTS = [
  {
    path: 'COM3',
    name: 'CP2102 USB to UART Bridge (COM3)',
    manufacturer: 'Silicon Labs',
    serialNumber: '0001',
    pnpId: 'USB\\VID_10C4&PID_EA60\\0001',
    vendorId: '10C4',
    productId: 'EA60',
    kind: 'bridge',
    chip: 'CP210x',
    stableId: 'USB\\VID_10C4&PID_EA60\\0001',
  },
];

test('ports/list returns the catalog ports in the RPC success envelope', async () => {
  let observedOptions;
  const signal = new AbortController().signal;
  const peer = { id: 'test-peer' };
  const handler = createSerialLogRpcHandler({
    catalog: {
      list: async (options) => {
        observedOptions = options;
        return PORTS;
      },
    },
  });

  const result = await handler('ports/list', { refresh: true }, signal, peer);

  assert.deepEqual(result, { ok: true, value: { ports: PORTS } });
  assert.equal(observedOptions.signal, signal);
  assert.equal(observedOptions.peer, peer);
});

test('ports/list converts catalog failures into port/list-failed', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: {
      list: async () => {
        throw new Error('access denied');
      },
    },
  });

  const result = await handler('ports/list', {}, undefined, {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'port/list-failed');
  assert.equal(result.error.message, 'access denied');
  assert.equal('details' in result.error, false);
});

test('unknown endpoints return serialLog/unknown-endpoint without touching the catalog', async () => {
  let called = false;
  const handler = createSerialLogRpcHandler({
    catalog: {
      list: async () => {
        called = true;
        return PORTS;
      },
    },
  });

  const result = await handler('ports/connect', {}, undefined, {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'serialLog/unknown-endpoint');
  assert.equal('details' in result.error, false);
  assert.equal(called, false);
});

test('session/open validates its payload and returns the opened session', async () => {
  let openedOptions;
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open(options) {
        openedOptions = options;
        return {
          getInfo: () => ({
            id: 'session-1',
            path: options.path,
            baudRate: options.baudRate,
            kind: options.kind,
          }),
        };
      },
      async close() {
        return true;
      },
    },
  });

  const result = await handler('session/open', {
    path: ' COM3 ',
    baudRate: 115200,
    kind: 'bridge',
    maxLines: 500,
    maxBytes: 65536,
  }, undefined, {});

  assert.deepEqual(result, {
    ok: true,
    value: {
      session: { id: 'session-1', path: 'COM3', baudRate: 115200, kind: 'bridge' },
    },
  });
  assert.deepEqual(openedOptions, {
    path: 'COM3',
    baudRate: 115200,
    kind: 'bridge',
    channel: 'panel',
    maxLines: 500,
    maxBytes: 65536,
  });
});

test('session/open forwards stableId and autoReconnect and keeps the stable id in session info', async () => {
  let openedOptions;
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open(options) {
        openedOptions = options;
        return {
          getInfo: () => ({
            id: 'session-stable',
            path: options.path,
            baudRate: options.baudRate,
            stableId: options.stableId,
          }),
        };
      },
      async close() {
        return true;
      },
    },
  });

  const result = await handler('session/open', {
    path: 'COM3',
    baudRate: 115200,
    kind: 'native',
    stableId: 'usb-stable-1',
    autoReconnect: true,
  }, undefined, {});

  assert.deepEqual(openedOptions, {
    path: 'COM3',
    baudRate: 115200,
    kind: 'native',
    stableId: 'usb-stable-1',
    autoReconnect: true,
    channel: 'panel',
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'session-stable',
        path: 'COM3',
        baudRate: 115200,
        stableId: 'usb-stable-1',
      },
    },
  });
});

test('session/open forwards serial framing, flow, and signal options', async () => {
  let openedOptions;
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open(options) {
        openedOptions = options;
        return {
          getInfo: () => ({
            id: 'session-framing',
            path: options.path,
            baudRate: options.baudRate,
            kind: options.kind,
            dataBits: options.dataBits,
            parity: options.parity,
            stopBits: options.stopBits,
            flow: options.flow,
            rts: options.rts,
            dtr: options.dtr,
          }),
        };
      },
      async close() {
        return true;
      },
    },
  });

  const result = await handler('session/open', {
    path: 'COM3',
    baudRate: 921600,
    kind: 'native',
    dataBits: 7,
    parity: 'even',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
  }, undefined, {});

  assert.deepEqual(openedOptions, {
    path: 'COM3',
    baudRate: 921600,
    kind: 'native',
    dataBits: 7,
    parity: 'even',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
    channel: 'panel',
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'session-framing',
        path: 'COM3',
        baudRate: 921600,
        kind: 'native',
        dataBits: 7,
        parity: 'even',
        stopBits: 2,
        flow: 'rtscts',
        rts: true,
        dtr: true,
      },
    },
  });
});

test('session/open rejects invalid payloads with session/validation-failed', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open() {
        throw new Error('must not be called');
      },
      async close() {
        return true;
      },
    },
  });

  const invalidPayloads = [
    null,
    {},
    { path: '   ', baudRate: 115200 },
    { path: 'COM3', baudRate: '115200' },
    { path: 'COM3', baudRate: 0 },
    { path: 'COM3', baudRate: 115200, kind: 'usb' },
    { path: 'COM3', baudRate: 115200, stableId: 42 },
    { path: 'COM3', baudRate: 115200, autoReconnect: 'yes' },
    { path: 'COM3', baudRate: 115200, maxLines: 0 },
    { path: 'COM3', baudRate: 115200, maxBytes: '1024' },
    { path: 'COM3', baudRate: 115200, dataBits: 4 },
    { path: 'COM3', baudRate: 115200, dataBits: 9 },
    { path: 'COM3', baudRate: 115200, dataBits: '8' },
    { path: 'COM3', baudRate: 115200, parity: 'mark' },
    { path: 'COM3', baudRate: 115200, parity: 0 },
    { path: 'COM3', baudRate: 115200, stopBits: 1.5 },
    { path: 'COM3', baudRate: 115200, stopBits: 3 },
    { path: 'COM3', baudRate: 115200, stopBits: '1' },
    { path: 'COM3', baudRate: 115200, flow: 'hardware' },
    { path: 'COM3', baudRate: 115200, rts: 'yes' },
    { path: 'COM3', baudRate: 115200, dtr: 1 },
  ];

  for (const payload of invalidPayloads) {
    const result = await handler('session/open', payload, undefined, {});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(payload));
  }
});

test('session/open converts service failures into session/open-failed', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open() {
        throw new Error('port is busy');
      },
      async close() {
        return true;
      },
    },
  });

  const result = await handler('session/open', { path: 'COM3', baudRate: 115200 }, undefined, {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/open-failed');
  assert.match(result.error.message, /port is busy/);
});

test('session/open passes through mapped port error codes', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open() {
        throw Object.assign(new Error('Opening COM3: Access denied'), { code: 'port/busy' });
      },
      async close() {
        return true;
      },
    },
  });

  const result = await handler('session/open', { path: 'COM3', baudRate: 115200 }, undefined, {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'port/busy');
  assert.match(result.error.message, /Access denied/);
});

test('session/close closes the matching session and reports missing sessions', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open() {
        throw new Error('not used');
      },
      async close(sessionId) {
        return sessionId === 'session-1';
      },
    },
  });

  assert.deepEqual(await handler('session/close', { sessionId: 'session-1' }, undefined, {}), {
    ok: true,
    value: { closed: true },
  });

  const missing = await handler('session/close', { sessionId: 'missing' }, undefined, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');

  const invalid = await handler('session/close', {}, undefined, {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'session/validation-failed');
});

test('session/close keeps session/close-timeout and gives the panel actionable copy', async () => {
  // The panel has no copy for this code, so it falls back to its generic
  // connection-error title and appends `code · message`; the message is the
  // only place a user can read what actually happened and what to do next.
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open() {
        throw new Error('not used');
      },
      async close() {
        throw Object.assign(
          new Error('Serial port close timed out; the operating system still holds the handle'),
          { code: 'session/close-timeout' },
        );
      },
    },
  });

  const result = await handler('session/close', { sessionId: 'session-1' }, undefined, {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/close-timeout');
  assert.match(result.error.message, /驱动仍握有串口句柄/);
  assert.match(result.error.message, /重新插拔设备/);
  assert.doesNotMatch(result.error.message, /Serial port close timed out/);
});

test('session/list returns every open session and reports an empty list without a service', async () => {
  const sessions = [
    { id: 's1', path: 'COM3', baudRate: 115200, kind: 'bridge', state: 'connected' },
    { id: 's2', path: 'COM7', baudRate: 921600, kind: 'native', state: 'connected', stableId: 'usb-1' },
  ];
  let calls = 0;
  const handler = createSerialLogRpcHandler({
    service: {
      listSessions() {
        calls += 1;
        return sessions;
      },
    },
  });

  assert.deepEqual(await handler('session/list', {}, undefined, {}), {
    ok: true,
    value: { projectKey: UNCATEGORIZED_PROJECT_KEY, sessions },
  });
  assert.equal(calls, 1);

  const noService = createSerialLogRpcHandler({ catalog: { list: async () => PORTS } });
  assert.deepEqual(await noService('session/list', {}, undefined, {}), {
    ok: true,
    value: { projectKey: UNCATEGORIZED_PROJECT_KEY, sessions: [] },
  });
});

test('session/list reports the project key it resolved and filtered by', async () => {
  const calls = [];
  const handler = createSerialLogRpcHandler({
    service: {
      listSessions(options) {
        calls.push(options);
        return [];
      },
    },
    resolveCallerScope: (dshSessionId) => (dshSessionId === 'sess-a' ? 'C:/work/a' : null),
  });

  const result = await handler('session/list', {
    scopeLevel: 'project',
    dshSessionId: 'sess-a',
  }, undefined, {});

  assert.deepEqual(result, {
    ok: true,
    value: { projectKey: 'C:/work/a', sessions: [] },
  });
  // The panel receives the key the Host actually used — it can never derive one
  // from the browser, so this response is the only place it learns its scope.
  assert.deepEqual(calls[0], {
    scope: { level: 'project', projectKey: 'C:/work/a', dshSessionId: 'sess-a' },
  });
});

test('session/list converts service failures into session/list-failed', async () => {
  const handler = createSerialLogRpcHandler({
    service: {
      listSessions() {
        throw new Error('session map unavailable');
      },
    },
  });

  const result = await handler('session/list', {}, undefined, {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/list-failed');
  assert.match(result.error.message, /session map unavailable/);
});

test('session/write decodes utf8, hex, base64, and byte arrays before delegating', async () => {
  const writes = [];
  const handler = createSerialLogRpcHandler({
    service: {
      async write(sessionId, data) {
        writes.push({ sessionId, data });
        return { bytesWritten: data.length };
      },
    },
  });

  assert.deepEqual(
    await handler('session/write', { sessionId: ' s1 ', data: 'AT\r\n' }, undefined, {}),
    { ok: true, value: { bytesWritten: 4 } },
  );
  await handler('session/write', { sessionId: 's1', data: '410a', encoding: 'hex' }, undefined, {});
  // 空白容忍来自工具侧那份更宽的实现：解码统一后 RPC 也认。
  await handler('session/write', { sessionId: 's1', data: '41 0A', encoding: 'hex' }, undefined, {});
  await handler('session/write', { sessionId: 's1', data: 'QVQ=', encoding: 'base64' }, undefined, {});
  await handler('session/write', { sessionId: 's1', data: [0x41, 0x42, 0x43] }, undefined, {});
  await handler('session/write', { sessionId: 's1', data: '欢迎' }, undefined, {});

  assert.deepEqual(writes.map((entry) => entry.sessionId), ['s1', 's1', 's1', 's1', 's1', 's1']);
  assert.deepEqual(writes.map((entry) => entry.data.toString('hex')), [
    Buffer.from('AT\r\n').toString('hex'),
    '410a',
    '410a',
    Buffer.from('QVQ=', 'base64').toString('hex'),
    '414243',
    Buffer.from('欢迎').toString('hex'),
  ]);
  for (const entry of writes) assert.ok(Buffer.isBuffer(entry.data));
});

test('session/write rejects malformed payloads, invalid bytes, and oversized data', async () => {
  let called = false;
  const handler = createSerialLogRpcHandler({
    service: {
      async write() {
        called = true;
        return { bytesWritten: 0 };
      },
    },
  });

  const invalidPayloads = [
    null,
    {},
    { sessionId: '   ', data: 'AT' },
    { sessionId: 42, data: 'AT' },
    { data: 'AT' },
    { sessionId: 's1' },
    { sessionId: 's1', data: '' },
    { sessionId: 's1', data: [] },
    { sessionId: 's1', data: 'abc', encoding: 'hex' },
    { sessionId: 's1', data: 'zz', encoding: 'hex' },
    { sessionId: 's1', data: 'abc', encoding: 'base64' },
    { sessionId: 's1', data: 'AT', encoding: 'utf16' },
    { sessionId: 's1', data: [0x41, 256] },
    { sessionId: 's1', data: [-1] },
    { sessionId: 's1', data: [1.5] },
    { sessionId: 's1', data: 42 },
    { sessionId: 's1', data: 'a'.repeat(1024 * 1024 + 1) },
  ];

  for (const payload of invalidPayloads) {
    const result = await handler('session/write', payload, undefined, {});
    assert.equal(result.ok, false, JSON.stringify(payload)?.slice(0, 120));
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(payload)?.slice(0, 120));
  }
  assert.equal(called, false);
});

test('session/write reports unknown sessions and service write failures', async () => {
  const handler = createSerialLogRpcHandler({
    service: {
      async write(sessionId) {
        throw Object.assign(new Error(`No active session ${sessionId}`), { code: 'session/not-found' });
      },
    },
  });

  const missing = await handler('session/write', { sessionId: 'missing', data: 'AT' }, undefined, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');

  const unavailable = createSerialLogRpcHandler({ service: {} });
  const noService = await unavailable('session/write', { sessionId: 's1', data: 'AT' }, undefined, {});
  assert.equal(noService.ok, false);
  assert.equal(noService.error.code, 'session/write-failed');
});

test('session/write Fetch route dispatches the short session/write endpoint', async () => {
  const handler = createSerialLogRpcHandler({
    service: {
      async write(sessionId, data) {
        return { bytesWritten: data.length, sessionId };
      },
    },
  });
  const fetchRoute = createSerialLogFetchHandler({
    handler,
    method: 'serialLog/session/write',
    endpoint: 'session/write',
  });

  const response = await fetchRoute(new Request('http://localhost/api/serialLog/session/write', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-write',
      method: 'serialLog/session/write',
      payload: { sessionId: 's1', data: '510d0a', encoding: 'hex' },
    }),
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    type: 'server-response',
    rpcId: 'rpc-write',
    result: {
      ok: true,
      value: { bytesWritten: 3 },
    },
  });
});

test('session/open Fetch route dispatches the short session/open endpoint', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      async open(options) {
        return { getInfo: () => ({ id: 'session-2', ...options }) };
      },
      async close() {
        return true;
      },
    },
  });
  const fetchRoute = createSerialLogFetchHandler({
    handler,
    method: 'serialLog/session/open',
    endpoint: 'session/open',
  });

  const response = await fetchRoute(new Request('http://localhost/api/serialLog/session/open', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-open',
      method: 'serialLog/session/open',
      payload: { path: 'COM3', baudRate: 115200 },
    }),
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    type: 'server-response',
    rpcId: 'rpc-open',
    result: {
      ok: true,
      value: {
        session: { id: 'session-2', path: 'COM3', baudRate: 115200, channel: 'panel' },
      },
    },
  });
});

test('ports/list marks a port in use only while a serial session holds it', async () => {
  const makeHandler = (state) => createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
    service: {
      listSessions: () => [
        { id: 's1', transport: 'serial', path: PORTS[0].path, state },
        { id: 's2', transport: 'ssh', path: PORTS[0].path, state: 'connected' },
      ],
    },
  });

  const busy = await makeHandler('connected')('ports/list', {}, undefined, {});
  assert.equal(busy.value.ports[0].inUse, true);

  const idle = await makeHandler('waiting-device')('ports/list', {}, undefined, {});
  assert.equal(idle.value.ports[0].inUse, false, 'waiting-device and ssh sessions hold no port');
});

test('the Fetch route accepts a client-request envelope and returns a server-response envelope', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
  });
  const fetchRoute = createSerialLogFetchHandler({ handler });

  const response = await fetchRoute(new Request('http://localhost/api/serialLog/ports/list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-1',
      method: 'serialLog/ports/list',
      payload: {},
    }),
  }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    type: 'server-response',
    rpcId: 'rpc-1',
    result: { ok: true, value: { ports: PORTS } },
  });
});

test('the Fetch route rejects malformed and mismatched client-request envelopes with 400', async () => {
  const handler = createSerialLogRpcHandler({
    catalog: { list: async () => PORTS },
  });
  const fetchRoute = createSerialLogFetchHandler({ handler });

  const malformed = await fetchRoute(new Request('http://localhost/api/serialLog/ports/list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{',
  }));
  assert.equal(malformed.status, 400);

  const mismatched = await fetchRoute(new Request('http://localhost/api/serialLog/ports/list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: 'rpc-2',
      method: 'serialLog/ports/connect',
      payload: {},
    }),
  }));
  assert.equal(mismatched.status, 400);
  assert.deepEqual(await mismatched.json(), {
    type: 'server-response',
    rpcId: 'rpc-2',
    result: {
      ok: false,
      error: {
        code: 'gateway/bad-request',
        message: 'invalid client-request message',
      },
    },
  });
});

test('session/current returns the active session info or null', async () => {
  let active = {
    getInfo: () => ({ id: 'session-1', path: 'COM3', baudRate: 115200 }),
  };
  const handler = createSerialLogRpcHandler({
    service: {
      findSerialSession: () => active,
    },
  });

  const present = await handler('session/current', {}, undefined, {});
  assert.deepEqual(present, {
    ok: true,
    value: {
      projectKey: UNCATEGORIZED_PROJECT_KEY,
      session: { id: 'session-1', path: 'COM3', baudRate: 115200 },
    },
  });

  active = null;
  const empty = await handler('session/current', {}, undefined, {});
  assert.deepEqual(empty, { ok: true, value: { projectKey: UNCATEGORIZED_PROJECT_KEY, session: null } });
});

test('ssh/terminal/open validates and forwards normalized SSH options and returns the session', async () => {
  let openedOptions;
  const handler = createSerialLogRpcHandler({
    service: {},
    sshConnect: {
      async open(options) {
        openedOptions = options;
        return {
          getInfo: () => ({
            id: 'ssh-1',
            transport: 'ssh',
            host: options.host,
            user: options.user,
            port: options.port,
            label: `${options.user}@${options.host}`,
            state: 'connected',
          }),
        };
      },
    },
  });

  const result = await handler('ssh/terminal/open', {
    host: ' example.com ',
    user: ' alice ',
    port: 2222,
    identityFile: 'C:\\keys\\id_ed25519',
    password: 'secret',
    maxLines: 500,
  }, undefined, {});

  assert.deepEqual(openedOptions, {
    host: 'example.com',
    user: 'alice',
    port: 2222,
    connectTimeoutMs: 10000,
    cols: 120,
    rows: 30,
    identityFile: 'C:\\keys\\id_ed25519',
    password: 'secret',
    maxLines: 500,
    channel: 'panel',
    scope: resolveScope({}),
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'ssh-1',
        transport: 'ssh',
        host: 'example.com',
        user: 'alice',
        port: 2222,
        label: 'alice@example.com',
        state: 'connected',
      },
    },
  });
});

test('ssh/terminal/open rejects malformed hosts, users, ports, identity files, and limits', async () => {
  let called = false;
  const handler = createSerialLogRpcHandler({
    service: {},
    sshConnect: {
      async open() {
        called = true;
        throw new Error('must not be called');
      },
    },
  });

  const invalidPayloads = [
    null,
    {},
    { host: 'h', user: '' },
    { host: '', user: 'u' },
    { host: '-oProxyCommand=calc', user: 'u' },
    { host: 'h', user: 'a@b' },
    { host: 'h', user: 'u', port: 0 },
    { host: 'h', user: 'u', port: 65536 },
    { host: 'h', user: 'u', port: '22' },
    { host: 'h', user: 'u', identityFile: 42 },
    { host: 'h', user: 'u', identityFile: 'id\nfile' },
    { host: 'h', user: 'u', password: 42 },
    { host: 'h', user: 'u', password: 'x'.repeat(1025) },
    { host: 'h', user: 'u', connectTimeoutMs: 0 },
    { host: 'h', user: 'u', cols: 0 },
    { host: 'h', user: 'u', rows: 0 },
    { host: 'h', user: 'u', maxLines: 0 },
    { host: 'h', user: 'u', maxBytes: 'x' },
  ];

  for (const payload of invalidPayloads) {
    const result = await handler('ssh/terminal/open', payload, undefined, {});
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, 'ssh/validation-failed', JSON.stringify(payload));
  }
  assert.equal(called, false);
});

test('ssh/terminal/open passes through SSH error codes and reports unavailable or unknown failures', async () => {
  const authFailure = createSerialLogRpcHandler({
    service: {},
    sshConnect: {
      async open() {
        throw Object.assign(new Error('Permission denied (publickey)'), { code: 'ssh/auth-failed' });
      },
    },
  });
  const auth = await authFailure('ssh/terminal/open', { host: 'h', user: 'u' }, undefined, {});
  assert.equal(auth.ok, false);
  assert.equal(auth.error.code, 'ssh/auth-failed');
  assert.match(auth.error.message, /Permission denied/);

  const genericFailure = createSerialLogRpcHandler({
    service: {},
    sshConnect: {
      async open() {
        throw new Error('spawn failed');
      },
    },
  });
  const generic = await genericFailure('ssh/terminal/open', { host: 'h', user: 'u' }, undefined, {});
  assert.equal(generic.error.code, 'ssh/terminal-open-failed');

  const noService = createSerialLogRpcHandler({ catalog: { list: async () => PORTS } });
  const unavailable = await noService('ssh/terminal/open', { host: 'h', user: 'u' }, undefined, {});
  assert.equal(unavailable.error.code, 'ssh/terminal-open-failed');
});

test('ssh/terminal/active remembers the panel tab and rejects unknown sessions', async () => {
  let active = null;
  const handler = createSerialLogRpcHandler({
    service: {
      getSshTerminalSession: id => (id === 'ssh-1' ? { getInfo: () => ({ id }) } : null),
      setActiveSshTerminal(sessionId) {
        if (sessionId !== 'ssh-1') return false;
        active = sessionId;
        return true;
      },
    },
  });

  const ok = await handler('ssh/terminal/active', { sessionId: 'ssh-1' }, undefined, {});
  assert.equal(ok.ok, true);
  assert.equal(active, 'ssh-1');

  const missing = await handler('ssh/terminal/active', { sessionId: 'ssh-missing' }, undefined, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');
});

test('the Host plugin registers every exact Fetch route and both upgrade streams', async () => {
  const mod = await import('../index.js');
  const effects = [];
  const fetchRoutes = [];
  const upgradeRoutes = [];
  const ctx = {
    effect(callback, label) {
      const dispose = callback();
      effects.push({ label, dispose });
      return dispose;
    },
    inject() {
      // The optional tools service is not present in this routing test.
    },
    connection: {
      admitConnection() {
        return { peer: { id: 'test-peer' }, release: () => {} };
      },
      fetch: {
        register(route) {
          fetchRoutes.push(route);
          return () => {};
        },
      },
    },
    webServer: {
      registerUpgrade(route) {
        upgradeRoutes.push(route);
        return () => {};
      },
    },
  };

  mod.apply(ctx);

  assert.deepEqual(mod.inject, ['connection', 'webServer', 'credentials', 'sessions']);
  assert.deepEqual(
    fetchRoutes.map((route) => route.path).sort(),
    [
      '/api/serialLog/logs/prune',
      '/api/serialLog/logs/read',
      '/api/serialLog/logs/sessions',
      '/api/serialLog/logs/settings',
      '/api/serialLog/ports/list',
      '/api/serialLog/session/close',
      '/api/serialLog/session/current',
      '/api/serialLog/session/list',
      '/api/serialLog/session/open',
      '/api/serialLog/session/write',
      '/api/serialLog/ssh/guard/get',
      '/api/serialLog/ssh/guard/set',
      '/api/serialLog/ssh/host-key/changes',
      '/api/serialLog/ssh/profiles/audit',
      '/api/serialLog/ssh/profiles/create',
      '/api/serialLog/ssh/profiles/delete',
      '/api/serialLog/ssh/profiles/list',
      '/api/serialLog/ssh/profiles/repair',
      '/api/serialLog/ssh/profiles/rotate',
      '/api/serialLog/ssh/profiles/update',
      '/api/serialLog/ssh/terminal/active',
      '/api/serialLog/ssh/terminal/archive',
      '/api/serialLog/ssh/terminal/archive-now',
      '/api/serialLog/ssh/terminal/input',
      '/api/serialLog/ssh/terminal/open',
      '/api/serialLog/ssh/terminal/resize',
    ],
  );
  for (const route of fetchRoutes) {
    assert.deepEqual(route.methods, ['POST']);
    assert.equal(route.requestBody, 'buffered');
    assert.equal(typeof route.fetch, 'function');
  }

  assert.equal(upgradeRoutes.length, 2);
  assert.deepEqual(upgradeRoutes.map((route) => route.path).sort(), [
    '/serialLog/ssh/terminal/stream',
    '/serialLog/stream',
  ]);
  for (const route of upgradeRoutes) assert.equal(typeof route.handler, 'function');

  const malformed = await fetchRoutes
    .find((route) => route.path.endsWith('/ports/list'))
    .fetch(new Request('http://localhost/api/serialLog/ports/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    }));
  assert.equal(malformed.status, 400);
  assert.ok(effects.some((entry) => entry.label === 'serial-log: rpc ports/list'));
  assert.ok(effects.some((entry) => entry.label === 'serial-log: rpc ssh/terminal/open'));
  assert.ok(effects.some((entry) => entry.label === 'serial-log: stream'));
  assert.ok(effects.some((entry) => entry.label === 'serial-log: ssh terminal stream'));
  assert.ok(effects.some((entry) => entry.label === 'serial-log: xterm assets'));
  assert.ok(effects.some((entry) => entry.label === 'serial-log: service'));
});


/* ───────────── 动作面：sessions.close / retry / activate（U13，§4.4 B + §4.1 通则 2） ───────────── */

const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff)).toString('base64url');
const GLOBAL = Object.freeze({ level: 'global' });

/**
 * 一个停在指定公开状态上的会话服务替身：只实现动作面会碰的那几个方法。
 *
 * `closeGate` 是一个手动的闸：置上之后 `close()` 会挂住，用例由此把"第二次调用到达时
 * 第一次还在飞"这件事确定性地摆出来（不靠 setTimeout 猜时序）。
 */
function sessionSurface({ state = 'open', closeGate = null } = {}) {
  const calls = { close: 0, open: 0, clearUnread: 0, select: 0 };
  let current = state;
  let gate = closeGate;
  const session = {
    getInfo: () => ({ id: 's1', path: 'COM3', baudRate: 115200, sessionType: 'serial' }),
    getState: () => (current === 'closed' ? 'disconnected' : current === 'error' ? 'error' : current === 'opening' ? 'connecting' : 'connected'),
    snapshot: () => ({ lines: [] }),
    /** 未读是会话自己的属性：清一次就在服务上留一条可观察的痕（幂等与否据此判）。 */
    clearUnread: () => {
      calls.clearUnread += 1;
      return []; 
    },
  };
  const listed = [];
  const service = {
    calls,
    listSessions: () => (current === 'closed' ? listed : [{
      id: 's1', sessionType: 'serial', kind: 'native', name: 'COM3 #1', project: 'uncategorized',
      agent: null, openedBy: 'human', openedAt: 1, state: current, active: false, unread: false,
      presence: 'online', path: 'COM3', baudRate: 115200,
    }, ...listed]),
    getSession: (id) => (id === 's1' && current !== 'closed' ? session : null),
    getSshTerminalSession: () => null,
    async close(id) {
      calls.close += 1;
      if (gate !== null) await gate;
      if (current === 'error' && service.closeFails === true) throw Object.assign(new Error('close timed out'), { code: 'session/close-timeout' });
      current = 'closed';
      return true;
    },
    async open() {
      calls.open += 1;
      current = 'open';
      return session;
    },
    activeSessions: {
      current: () => service.activeId ?? null,
      select: (scope, id) => {
        calls.select += 1;
        service.activeId = id;
        return id;
      },
    },
    /** 手动放行在飞的关闭（用例自己控制节奏）。 */
    releaseClose() { gate = null; return service; },
  };
  return service;
}

function surfaceDispatcher(services) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services });
  return {
    clients,
    call: (action, params = {}) => dispatcher.dispatch(
      { action, params, client: { kind: 'shell', pid: 1 } },
      { token: ROOT_TOKEN },
    ),
  };
}

test('sessions.close: second concurrent call joins the in-flight one', async () => {
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const services = { sessions: sessionSurface({ state: 'open', closeGate: gate }) };
  const { call } = surfaceDispatcher(services);

  // 两次调用在同一拍发出：第二次到达时第一次的 close() 还挂在那道闸上。
  const first = call('sessions.close', { sessionId: 's1' });
  await Promise.resolve();
  const second = call('sessions.close', { sessionId: 's1' });

  // 放行之后两边都成功，且**服务只被关了一次**（不叠新增关闭）。
  openGate();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true, JSON.stringify(a.error));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.deepEqual(a, b, '加入的那次与在飞的那次共用同一个结果');
  assert.deepEqual(a.value, { sessionId: 's1', closed: true });
  assert.equal(services.sessions.calls.close, 1, '单飞：并发的第二次不许再叠一次关闭');

  // 关完之后再调：已不在注册表，`session/not-found`（§4.4 B 的"成功后再调"）。
  const again = await call('sessions.close', { sessionId: 's1' });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'session/not-found');
  assert.equal(services.sessions.calls.close, 1, 'not-found 不触发第二次关闭');
});

test('sessions.retry: only valid from error', async () => {
  // ① 非 error 态的**跨状态**迁移一律非法：I2（open→opening）与 I6（closing→opening）。
  //    §4.4 B 的"只对 error 态有效"就落在这两条边上。
  for (const state of ['open', 'closing']) {
    const services = { sessions: sessionSurface({ state }) };
    const { call } = surfaceDispatcher(services);
    const result = await call('sessions.retry', { sessionId: 's1' });
    assert.equal(result.ok, false, `${state} 态不许 retry`);
    assert.equal(result.error.code, 'session/validation-failed', `${state} → opening 是非法迁移`);
    assert.equal(services.sessions.calls.open, 0, `${state} 态不许真的重开`);
    assert.equal(services.sessions.calls.close, 0);
  }

  // `opening→opening` 在合法边表里是自环（§4.2：自环不改变状态），但"重试一个正在打开
  // 的会话"没有语义——它只能由**受理**发起，所以仍以 validation 拒绝，且不叠副作用。
  {
    const services = { sessions: sessionSurface({ state: 'opening' }) };
    const { call } = surfaceDispatcher(services);
    const result = await call('sessions.retry', { sessionId: 's1' });
    assert.equal(result.ok, false, 'opening 态不许 retry');
    assert.equal(result.error.code, 'session/validation-failed');
    assert.equal(services.sessions.calls.open, 0);
    assert.equal(services.sessions.calls.close, 0);
  }

  // ② 不存在的 id 是 not-found（与"别人的"同形），不是 validation。
  {
    const { call } = surfaceDispatcher({ sessions: sessionSurface({ state: 'open' }) });
    const missing = await call('sessions.retry', { sessionId: 'nope' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'session/not-found');
  }

  // ③ error 态可以 retry（T9：同一会话就地重开）。
  {
    const services = { sessions: sessionSurface({ state: 'error' }) };
    const { call } = surfaceDispatcher(services);
    const result = await call('sessions.retry', { sessionId: 's1' });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(services.sessions.calls.close, 1, '先关掉那条 error 会话');
    assert.equal(services.sessions.calls.open, 1, '再按原端点重开一条');
    assert.equal(result.value.session.state, 'open', '重试成功后在 open 态');
  }

  // ④ 并发两次 retry 共用一次重开（单飞：加入在飞的那次，不叠开第二条）。
  {
    const services = { sessions: sessionSurface({ state: 'error' }) };
    const { call } = surfaceDispatcher(services);
    const [a, b] = await Promise.all([
      call('sessions.retry', { sessionId: 's1' }),
      call('sessions.retry', { sessionId: 's1' }),
    ]);
    assert.equal(a.ok, true, JSON.stringify(a.error));
    assert.deepEqual(a, b, '并发的第二次拿到的是同一次重试的结果');
    assert.equal(services.sessions.calls.open, 1, '单飞：只开了一条新会话');
    assert.equal(services.sessions.calls.close, 1, '单飞：只关了一次');
  }
});

test('sessions.activate: returns {activeSessionId, unreadCleared} and is idempotent', async () => {
  const services = { sessions: sessionSurface({ state: 'open' }) };
  const { call } = surfaceDispatcher(services);

  // 返回形状逐字对 §4.4 B：就是这两个键（与 E12 同名同义）。
  const first = await call('sessions.activate', { sessionId: 's1' });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.deepEqual(Object.keys(first.value).sort(), ['activeSessionId', 'unreadCleared']);
  assert.equal(first.value.activeSessionId, 's1');
  assert.deepEqual(first.value.unreadCleared, []);

  // 幂等：同值重复调用结果相同，且**无副作用**——不重选、不清未读。
  const selectAfterFirst = services.sessions.calls.select;
  const unreadAfterFirst = services.sessions.calls.clearUnread;
  const second = await call('sessions.activate', { sessionId: 's1' });
  assert.deepEqual(second, first, '同值重复调用逐字相同');
  assert.deepEqual(second.value.unreadCleared, [], '幂等的那次没有"新清掉的未读"');
  assert.equal(services.sessions.calls.select, selectAfterFirst, '同值重复调用不再动活动表');
  assert.equal(services.sessions.calls.clearUnread, unreadAfterFirst, '同值重复调用不再清未读');

  // 换目标才算真的动了一下：被顶掉的那条由服务清未读，返回值与 E12 同名同义。
  services.sessions.activeId = null;
  const firstSelect = services.sessions.calls.select;
  const switched = await call('sessions.activate', { sessionId: 's1' });
  assert.equal(switched.value.activeSessionId, 's1');
  assert.equal(services.sessions.calls.select, firstSelect + 1, '换目标那次重新选中');

  // `null` = 没有活动会话，同样幂等。
  const cleared = await call('sessions.activate', { sessionId: null });
  assert.deepEqual(cleared.value, { activeSessionId: null, unreadCleared: [] });
  const selectBeforeIdle = services.sessions.calls.select;
  const clearedAgain = await call('sessions.activate', { sessionId: null });
  assert.deepEqual(clearedAgain, cleared);
  assert.equal(services.sessions.calls.select, selectBeforeIdle, '已经是"没有活动会话"时不再重选');

  // 不存在的 id 是 not-found（不产生活动会话）。
  const missing = await call('sessions.activate', { sessionId: 'nope' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');
  assert.equal(services.sessions.activeId ?? null, null, '被拒的那次不改活动表');
});
