// U33 B1 挂载层验收：真的 `shell/window.html` DOM + 假接缝 + 真宿主脚本/加载器代码路径。
//
// 守的是评审 B1 的核心：壳窗口必须**真的**把三段式 UI 挂出来——
//   - 树（`shell.sidebar.tree`）→ `#sh-tree-slot`，首帧 `sessions.reset` 后能看到会话行；
//   - 会话页（`main`）→ `#sh-content-slot`，能看到 P2 面板；
//   - 退出键（`shell.quit`）→ `#sh-quit-slot`；
//   - 挂上之后静态骨架与「正在启动主机…」占位不再在 DOM 里。
//
// 这里不 mock React/DOM：用 jsdom + `shell/vendor/` 的真 React 18 UMD，eval 真
// `shell/host.mjs` 与构建产物 `client.js`；只有主机一侧是假的（rpc/events/stream）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { RESET_EVENT_NAME } from '../host/protocol.js';

const ROOT = new URL('..', import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), 'utf8');

function fakeSocket(role) {
  const listeners = new Map();
  const of = (type) => {
    if (!listeners.has(type)) listeners.set(type, []);
    return listeners.get(type);
  };
  return {
    role,
    addEventListener(type, listener) { of(type).push(listener); },
    removeEventListener(type, listener) {
      const list = of(type);
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    },
    emit(frame) {
      for (const listener of [...of('message')]) listener({ data: JSON.stringify(frame) });
    },
    close() {},
  };
}

/** 假主机内核：`connect()` 交回 `{rpc, events, stream, ...}`；不碰网络。 */
function fakeHost() {
  const eventSockets = [];
  const streamSockets = [];
  const impl = {
    async rpc(action) {
      // 会话页的数据面：`session/list` 交出与首帧 reset 同一条投影（生产里由主机的
      // session 存储回答；这里只是把「页面画得出来」所需的最小事实给齐）。
      if (String(action) === 'sessions.list' || String(action).includes('session/list')) {
        return { ok: true, value: { projectKey: 'dsh-io-workbench', sessions: [projection()] } };
      }
      return { ok: true, value: { host: { state: 'running' }, sessions: [] } };
    },
    events() {
      const socket = fakeSocket('events');
      eventSockets.push(socket);
      return { socket, close() {} };
    },
    stream(sessionId) {
      const socket = fakeSocket(`stream:${sessionId}`);
      streamSockets.push(socket);
      return { socket, close() {} };
    },
    onWindowEvent() { return () => {}; },
    windowCommand() {},
  };
  return { impl, eventSockets, streamSockets };
}

function projection(overrides = {}) {
  return {
    id: 's1',
    sessionType: 'serial',
    kind: 'native',
    name: 'COM3 #1',
    project: 'dsh-io-workbench',
    projectKey: 'dsh-io-workbench',
    agent: 'Claude Code',
    openedBy: 'human',
    openedAt: 1000,
    state: 'connected',
    active: true,
    unread: false,
    path: 'COM3',
    baudRate: 115200,
    ...overrides,
  };
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 带超时的轮询等待：client.js 的真实启动时间受机器负载影响（全量套件里尤甚），
 * 固定 tick(60) 只是猜一个「应该够」的毫秒数，猜错断言就提前执行。这里轮询
 * predicate 直到它为真；到点仍不为真则抛错，断言语义不变，只是不再赌时序。
 */
async function waitFor(predicate, { timeout = 2000, step = 10 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor: 等待超时（${timeout}ms）——等待的条件始终未成立`);
    }
    await tick(step);
  }
}

/**
 * 按 `window.html` 建文档，按 `<script>` 顺序装 React / 宿主脚本 / client.js。
 * `runScripts: 'outside-only'` 让我们显式 eval，且不联网。
 */
async function mountShell() {
  const html = read('shell/window.html');
  const dom = new JSDOM(html, { url: 'http://shell.test/', runScripts: 'outside-only' });
  const { window } = dom;
  // U38：壳加载器按 navigator.language 绑定 zh/en；jsdom 默认 en-US。这条用例守的是
  // 中文词典路径（下面是中文断言），所以把语言固定成 zh-CN 再装脚本。
  Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true });
  // client.js 的壳路径判据：`window.ioWorkbench.connect` 存在。
  const host = fakeHost();
  window.ioWorkbench = { connect: () => host.impl };

  window.eval(read('shell/vendor/react.production.min.js'));
  window.eval(read('shell/vendor/react-dom.production.min.js'));
  window.eval(read('shell/host.mjs'));
  window.eval(read('client.js'));
  // 文档已就绪时 client.js 自己会启动；这里再调一次入口（幂等）确保宿主已装。
  if (typeof window.__ioWorkbenchStart === 'function') window.__ioWorkbenchStart();
  // 等真实启动完成：client 已 connect() 并开好那条 /events，而不是赌 60ms 够用。
  await waitFor(() => host.eventSockets.length >= 1);
  return { dom, window, host };
}

test('mount: the real shell window paints the tree, the session page and the quit control', async () => {
  const mounted = await mountShell();
  const { window, host } = mounted;
  const document = window.document;
  try {
    // 三段式槽：静态骨架 / 占位 / 静态 ⏻ 都已被宿主脚本清掉。
    assert.equal(document.querySelector('#sh-tree-slot .sh-skeleton'), null, '静态树骨架已移除');
    assert.equal(document.querySelector('#sh-content-placeholder'), null, '「正在启动主机…」占位已移除');

    // 首帧基线：总装那条 /events 收到 reset，树槽里真的有会话行。
    assert.equal(host.eventSockets.length, 1, '整个壳只开一条 /events（B2）');
    host.eventSockets[0].emit({
      v: 1,
      seq: 1,
      at: 1,
      type: RESET_EVENT_NAME,
      data: { sessions: [projection()], projectKey: null, head: 1 },
    });
    // 等 reset 真正画进 DOM（树出现且至少一行会话），而不是赌固定毫秒。
    await waitFor(() => {
      const tree = document.querySelector('#sh-tree-slot [data-sh-tree="true"]');
      return tree !== null && tree.querySelectorAll('[data-sh-tree-row^="s:"]').length >= 1;
    });

    const treeSlot = document.querySelector('#sh-tree-slot');
    assert.ok(treeSlot.querySelector('[data-sh-tree="true"]'), '树真的挂在 #sh-tree-slot');
    const rows = treeSlot.querySelectorAll('[data-sh-tree-row^="s:"]');
    assert.ok(rows.length >= 1, '首帧 reset 后树槽里有会话行');
    assert.equal(rows[0].getAttribute('data-sh-tree-row'), 's:s1');

    const contentSlot = document.querySelector('#sh-content-slot');
    assert.ok(contentSlot.querySelector('.dsl-panel'), 'P2 会话页真的挂在 #sh-content-slot');
    assert.ok(contentSlot.querySelector('[data-dsl-pane="s1"]'), '内容区画出了该会话的页面');
    assert.equal(contentSlot.textContent.includes('正在启动主机…'), false, '内容区不再留着启动占位');

    const quitSlot = document.querySelector('#sh-quit-slot');
    assert.ok(quitSlot.querySelector('#sh-power'), '退出控件真的挂在 #sh-quit-slot');
    assert.equal(quitSlot.querySelectorAll('#sh-power').length, 1, '静态 ⏻ 没有被再画一遍');

    // 顶栏 chip 由接线驱动（不再永远停在「正在启动主机…」）。
    assert.equal(document.querySelector('#sh-host-label').textContent, '运行中');
    assert.equal(document.querySelector('#sh-host-chip').dataset.hostState, 'running');
  } finally {
    mounted.dom.window.close();
  }
});
