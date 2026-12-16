// 宿主替身：用真实 React 19 + 真实 client.js 工厂搭出面板，供 320px 越界量测。
//
// 上一版直接取 factory 返回值上的 SerialLogPanel，但那不是导出项（面板只在
// apply(ctx) 里通过 slots.register 交给宿主），所以渲染的是 undefined，React 报
// #130、量测全是 0。这里改成：造一个最小 ctx 调 apply()，从 slots.register 回掉里
// 拿到真实面板组件与真实模型（模型内部状态照旧，只是 rpc 由本文件回放）。
import React from './react.js';
import { createRoot } from './react-dom-client.js';
import entry from './client-bundle.js';
import { zh, en } from './i18n.js';

window.__errors = [];
window.addEventListener('error', event => { window.__errors.push(String(event.message)); });
window.addEventListener('unhandledrejection', event => { window.__errors.push(String(event.reason)); });

// 量测脚本用 Page.setDocumentContent 换参数，文档 URL 不带查询串，参数只能从
// 自己的 script URL 上取。
const params = new URLSearchParams(new URL(import.meta.url).search);
const state = params.get('state') === 'hidden' ? 'hidden' : 'shown';
const scene = params.get('scene') === 'empty' ? 'empty' : 'session';
// 本轮新增两个量集：英文语言包（locale=en）与分栏布局（layout=split-v/split-h）。
const locale = params.get('locale') === 'en' ? 'en' : 'zh';
const layout = ['split-v', 'split-h'].includes(params.get('layout')) ? params.get('layout') : 'single';
const dictionary = locale === 'en' ? en : zh;

const plugin = entry.factory(() => React);

const t = (key, values) => {
  const template = Object.prototype.hasOwnProperty.call(dictionary, key) ? dictionary[key] : key;
  if (values === undefined || values === null) return template;
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match);
};

// 只回放量测需要的那几支 rpc：端口目录、会话列表、当前会话；其余给空 ok。
const SESSION = {
  id: 's1',
  transport: 'serial',
  path: '/dev/ttyUSB0',
  baudRate: 115200,
  kind: 'native',
  stableId: 'usb-1',
  state: 'connected',
  projectKey: 'p1',
};
const reply = (method) => {
  if (method === 'serialLog/ports/list') {
    return { ok: true, value: { ports: [{ stableId: 'usb-1', path: '/dev/ttyUSB0', name: 'COM3', kind: 'native', inUse: true }] } };
  }
  if (method === 'serialLog/session/list') {
    return { ok: true, value: { projectKey: 'p1', sessions: scene === 'empty' ? [] : [SESSION] } };
  }
  if (method === 'serialLog/session/current') {
    return { ok: true, value: { projectKey: 'p1', session: scene === 'empty' ? null : SESSION } };
  }
  return { ok: true, value: {} };
};

const captured = {};
const fakeSocket = () => ({
  addEventListener: () => {},
  removeEventListener: () => {},
  close: () => {},
  send: () => {},
  readyState: 1,
});
const ctx = {
  effect: register => { register(); },
  locale: { register: () => {}, bind: () => t },
  connection: {
    rpc: { call: async (_ns, method) => reply(method) },
    openWebSocket: () => fakeSocket(),
  },
  sidebarRightTabs: { register: () => {} },
  sidebarRight: { openTab: () => {} },
  slots: {
    inject: (_name, register) => { register(); },
    register: (spec, component) => { captured[spec.name] = { spec, component }; return () => {}; },
  },
};

plugin.apply(ctx);

const main = captured.main;
if (main === undefined) {
  window.__errors.push('main slot was not registered');
} else {
  const props = main.spec.inject();
  const logModel = props.logModel;
  createRoot(document.getElementById('slot')).render(
    React.createElement(main.component, { ...props, t, dshSessionId: 's1' }),
  );

  // 会话是 rpc 异步 adopt 进来的：等模型真的拿到会话，再切侧边栏状态，
  // 等宿主类名真的落到 DOM 上，最后等布局稳定再置就绪。
  const deadline = Date.now() + 3000;
  const settle = () => {
    const ready = scene === 'empty' || logModel.getSnapshot().sessions.length > 0;
    if (!ready && Date.now() < deadline) {
      setTimeout(settle, 30);
      return;
    }
    logModel.setRailCollapsed(state === 'hidden');
    if (layout !== 'single') logModel.setLayout(layout);
    window.__logModel = logModel;
    const applied = () => (document.querySelector('.dsl-sidebar-collapsed') !== null) === (state === 'hidden')
      && document.querySelector(`.dsl-split-area[data-layout="${layout}"]`) !== null;
    // 桌面布局的 grid 列宽有 .18s 过渡：收起侧边栏后立刻量会量到动画中间态
    // （721px 下曾量到 678 与 679 两种值），这里等工具栏矩形连拍 3 次不变再停。
    let last = '';
    let same = 0;
    const wait = () => {
      const row = document.querySelector('[data-dsl-pane-actions]');
      const rect = row === null ? '' : `${row.getBoundingClientRect().left}|${row.getBoundingClientRect().width}`;
      if (rect !== '' && rect === last) same += 1;
      else same = 0;
      last = rect;
      const stable = applied() && same >= 3;
      if (stable || Date.now() > deadline) {
        requestAnimationFrame(() => requestAnimationFrame(() => { window.__ready = true; }));
        return;
      }
      setTimeout(wait, 50);
    };
    wait();
  };
  settle();
}
