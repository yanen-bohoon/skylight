import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLocaleService,
  fakeReact,
  loadEntry,
  sessionList,
} from './client-harness.mjs';
import { ACTION_NAMES } from '../host/protocol.js';

/**
 * 独立主机壳的装配回归。
 *
 * DSH 0.2/0.3 的渲染层上下文分支已随插件层退役删除（item 83/86）：`client.js`
 * 只认壳的 `connection.kernel`，模型只经 `lib/host-service-map` 说冻结动作名。
 * 这里钉住两件事：壳路径仍从 `kernel.connect()` 建接缝；没有内核的上下文必须
 * 当场失败，而不是退回一套已删除的 `/api/serialLog/*` 路由。
 */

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

function mainInjected(slots) {
  const main = slots.registrations.find(({ options }) => options.name === 'main');
  assert.ok(main, 'apply must register the main panel');
  return main.options.inject();
}

function shellContext({ kernel, slots, locales }) {
  return {
    effect: (callback) => callback(),
    locale: locales.service,
    connection: { kernel },
    slots: slots.service,
    sidebarRight: { openTab() {} },
    sidebarRightTabs: { register: () => () => {} },
    windowBridge: null,
    shellChrome: null,
    shellTheme: null,
    shell: true,
  };
}

test('壳路径：connection.kernel 建接缝，会话列表按冻结动作名发出', async () => {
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
  const ctx = shellContext({
    kernel: {
      connect() {
        connectCalls += 1;
        return impl;
      },
    },
    slots,
    locales,
  });

  assert.doesNotThrow(() => plugin.apply(ctx));
  assert.equal(connectCalls, 1, '壳必须经 connection.kernel.connect() 建接缝');
  const slotNames = slots.registrations.map(({ options }) => options.name);
  for (const name of ['shell.sidebar.tree', 'shell.sidebar.devices', 'shell.quit']) {
    assert.ok(slotNames.includes(name), `壳专用槽 ${name} 必须注册`);
  }

  const { logModel } = mainInjected(slots);
  await logModel.refreshSessions();
  assert.ok(
    rpcCalls.some(call => call.action === ACTION_NAMES.SESSIONS[0]),
    '壳内核仍按动作名收到 RPC（会话列表 = sessions.list）',
  );
  assert.equal(
    rpcCalls.some(call => String(call.action).startsWith('serialLog/')),
    false,
    '渲染层不许再发旧方法方言',
  );
  logModel.dispose();
});

test('没有壳内核的上下文当场失败，不退回已删除的 DSH 路由', () => {
  const { entry } = loadEntry();
  const plugin = entry.factory(() => fakeReact);
  const locales = createLocaleService();
  const slots = slotService();
  const ctx = shellContext({ kernel: undefined, slots, locales });

  assert.throws(
    () => plugin.apply(ctx),
    /独立主机壳必须提供 connection\.kernel/,
    'DSH 非壳分支已删除：缺内核是装配错误',
  );
});

test('会话列表回包的 projectKey 由壳模型采用（同一份冻结动作）', async () => {
  const { entry } = loadEntry();
  const plugin = entry.factory(() => fakeReact);
  const locales = createLocaleService();
  const slots = slotService();
  const rpcCalls = [];
  const impl = {
    async rpc(action, params) {
      rpcCalls.push({ action, params });
      if (action === 'sessions.list') {
        return { ok: true, value: { projectKey: 'shell-proj', sessions: sessionList(['s1']) } };
      }
      return { ok: true, value: {} };
    },
    events: () => ({ socket: null }),
    stream: () => ({ socket: null }),
  };
  const ctx = shellContext({ kernel: { connect: () => impl }, slots, locales });
  plugin.apply(ctx);
  const { logModel } = mainInjected(slots);
  await logModel.refreshSessions();
  assert.deepEqual([...logModel.getSnapshot().sessions].map(session => session.id), ['s1']);
  // Host 报回的项目键被模型采用：下一次会话请求带着它。
  await logModel.getCurrentSession();
  const later = rpcCalls.filter(call => call.action === 'sessions.list').at(-1);
  assert.equal(later.params.projectKey, 'shell-proj');
  logModel.dispose();
});
