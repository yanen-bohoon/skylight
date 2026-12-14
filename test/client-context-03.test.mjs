import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLocaleService,
  fakeReact,
  loadEntry,
  makeRouter,
  makeSocket,
  sessionList,
} from './client-harness.mjs';
import { SERIAL_LOG_STREAM_PATH } from '../host/stream-paths.js';
import { ACTION_NAMES } from '../host/protocol.js';

/**
 * DSH 0.3 的渲染层上下文是 cordis 严格代理：读未注入/未提供的键直接抛
 * `cannot get property "<key>" without inject`。这里把同一行为装成一个 Proxy——
 * 只回答插件 `inject` 声明过的服务，别的键一律抛错。
 */
function strictContext(services) {
  const provided = new Map(Object.entries(services));
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop === 'string' && provided.has(prop)) return provided.get(prop);
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
    has(_target, prop) {
      return typeof prop === 'string' && provided.has(prop);
    },
  });
}

function slotService() {
  const registrations = [];
  let insideInject = 0;
  return {
    registrations,
    service: {
      inject(name, callback) {
        insideInject += 1;
        try {
          return callback();
        } finally {
          insideInject -= 1;
        }
      },
      register(options, component) {
        assert.equal(insideInject, 1, 'slots.register must be called from inside slots.inject');
        const record = { options, component };
        registrations.push(record);
        return () => {};
      },
    },
  };
}

function dshConnection(router) {
  const calls = [];
  const sockets = [];
  const connection = {
    rpc: {
      call(channel, endpoint, payload, signal) {
        calls.push({ channel, endpoint, payload, signal });
        return router.request({ channel, endpoint, payload, signal });
      },
    },
    openWebSocket(path) {
      return makeSocket(path, calls, sockets);
    },
  };
  return { connection, calls, sockets };
}

function mainInjected(slots) {
  const main = slots.registrations.find(({ options }) => options.name === 'main');
  assert.ok(main, 'apply must register the main panel');
  return main.options.inject();
}

test('DSH 0.3：严格代理 ctx 不抛错，rpc 走 connection.rpc.call，流走 openWebSocket', async () => {
  const { entry } = loadEntry();
  const plugin = entry.factory(() => fakeReact);
  const locales = createLocaleService();
  const slots = slotService();
  const router = makeRouter({
    'serialLog/session/list': () => ({
      ok: true,
      value: { projectKey: 'proj-03', sessions: sessionList(['s1', 's2']) },
    }),
  });
  const { connection, calls, sockets } = dshConnection(router);
  assert.equal(Object.hasOwn(connection, 'transport'), false, '0.3 的 connection 没有 transport');

  const ctx = strictContext({
    effect: (callback) => callback(),
    locale: locales.service,
    connection,
    slots: slots.service,
    sidebarRight: { openTab() {} },
    sidebarRightTabs: { register: () => () => {} },
  });

  // 修复前这里就是激活故障：`ctx.shell` 在严格代理上直接抛 inject 错误。
  assert.doesNotThrow(() => plugin.apply(ctx), 'apply 不许读未注入的 ctx.shell 而炸掉');

  const { logModel } = mainInjected(slots);
  const refreshResult = await logModel.refreshSessions();
  assert.equal(refreshResult?.ok, true,
    `session/list 必须成功（实际回包：${JSON.stringify(refreshResult)}）`);

  const rpcCalls = calls.filter(call => call.channel === '/api');
  const list = rpcCalls.find(call => call.endpoint === 'serialLog/session/list');
  assert.ok(list, 'session/list 必须经 connection.rpc.call(\'/api\', …) 发出');
  assert.equal(list.payload.scopeLevel, 'project');

  assert.equal(sockets.length, 2, '每条会话一条流');
  for (const socket of sockets) {
    assert.ok(socket.path.startsWith(`${SERIAL_LOG_STREAM_PATH}?`), `流路径应从 /serialLog/stream? 开始：${socket.path}`);
    const query = new URLSearchParams(socket.path.slice(socket.path.indexOf('?') + 1));
    assert.ok(['s1', 's2'].includes(query.get('sessionId')), '流必须带 sessionId');
    assert.equal(query.get('projectKey'), 'proj-03', '流必须带作用域参数');
  }

  logModel.dispose();
});

test('壳路径回归：普通对象 ctx + shell:true 仍走 connection.kernel 建接缝', async () => {
  const { entry } = loadEntry();
  const plugin = entry.factory(() => fakeReact);
  const locales = createLocaleService();
  const slots = slotService();
  const rpcCalls = [];
  const streamCalls = [];
  const impl = {
    async rpc(action, params, options) {
      rpcCalls.push({ action, params, options });
      return { ok: true, value: { projectKey: 'shell-proj', sessions: [] } };
    },
    events() {
      return { socket: null };
    },
    stream(request) {
      streamCalls.push(request);
      return { socket: null };
    },
  };
  let connectCalls = 0;
  const connection = {
    transport: impl,
    kernel: {
      connect() {
        connectCalls += 1;
        return impl;
      },
    },
  };
  const ctx = {
    effect: (callback) => callback(),
    locale: locales.service,
    connection,
    slots: slots.service,
    sidebarRight: { openTab() {} },
    sidebarRightTabs: { register: () => () => {} },
    windowBridge: null,
    shellChrome: null,
    shell: true,
  };

  assert.doesNotThrow(() => plugin.apply(ctx));
  assert.equal(connectCalls, 1, 'shellMode 真分支必须经 connection.kernel.connect() 建接缝');
  const slotNames = slots.registrations.map(({ options }) => options.name);
  for (const name of ['shell.sidebar.tree', 'shell.sidebar.devices', 'shell.quit']) {
    assert.ok(slotNames.includes(name), `壳专用槽 ${name} 必须仍在 shellMode 下注册`);
  }

  const { logModel } = mainInjected(slots);
  await logModel.refreshSessions();
  assert.ok(
    rpcCalls.some(call => call.action === ACTION_NAMES.SESSIONS[0]),
    '壳内核仍按动作名收到 RPC（壳走冻结动作表，会话列表 = sessions.list）',
  );
  logModel.dispose();
});

test('DSH 0.2 回归：现成的 connection.transport 接缝优先于 rpc.call 原语', async () => {
  const { entry } = loadEntry();
  const plugin = entry.factory(() => fakeReact);
  const locales = createLocaleService();
  const slots = slotService();
  const seamCalls = [];
  const directCalls = [];
  const readySeam = {
    async rpc(action, params) {
      seamCalls.push({ action, params });
      return { ok: true, value: { projectKey: 'proj-02', sessions: [] } };
    },
    events: () => ({ socket: null }),
    stream: () => ({ socket: null }),
  };
  const connection = {
    transport: readySeam,
    rpc: {
      call(...args) {
        directCalls.push(args);
        return Promise.resolve({ ok: false, error: { code: 'unexpected', message: 'rpc.call must not be used' } });
      },
    },
  };
  const ctx = {
    effect: (callback) => callback(),
    locale: locales.service,
    connection,
    slots: slots.service,
    sidebarRight: { openTab() {} },
    sidebarRightTabs: { register: () => () => {} },
  };

  assert.doesNotThrow(() => plugin.apply(ctx));
  const { logModel } = mainInjected(slots);
  await logModel.refreshSessions();
  assert.ok(seamCalls.some(call => call.action === 'serialLog/session/list'), '0.2 现成接缝仍被原样使用');
  assert.equal(directCalls.length, 0, '有 connection.transport 时不许绕到 rpc.call');
  logModel.dispose();
});
