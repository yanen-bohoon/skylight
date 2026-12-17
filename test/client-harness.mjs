import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { SERIAL_LOG_STREAM_PATH, SSH_TERMINAL_STREAM_PATH } from '../host/stream-paths.js';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const clientPath = path.join(root, 'client.js');
export const clientSource = readFileSync(clientPath, 'utf8');

export const DEFAULT_PORTS = [
  {
    path: 'COM18',
    name: 'ESP32-S3',
    kind: 'native',
    stableId: 'COM18',
    chip: 'ESP32-S3',
    manufacturer: 'Espressif',
  },
  {
    path: 'COM15',
    name: 'STM32 CDC',
    kind: 'bridge',
    stableId: 'COM15',
    chip: 'STM32F4',
    manufacturer: 'STMicroelectronics',
  },
];

export function createElement(type, props, ...children) {
  return {
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  };
}

export const fakeReact = {
  createElement,
  useSyncExternalStore(_subscribe, getSnapshot) {
    return getSnapshot();
  },
};

export function createMemoryStorage() {
  const state = new Map();
  return {
    getItem(key) {
      return state.has(key) ? state.get(key) : null;
    },
    setItem(key, value) {
      state.set(String(key), String(value));
    },
    removeItem(key) {
      state.delete(key);
    },
    clear() {
      state.clear();
    },
    dump() {
      return Object.fromEntries(state);
    },
  };
}

export function loadEntry(initialStorage = null) {
  let captured;
  const storage = initialStorage ?? createMemoryStorage();
  const clipboard = [];
  const downloads = [];
  const documentListeners = new Map();
  const sandbox = {
    window: {
      // U24：`client.js` 自带壳的加载器外壳——入口在 `__ModuleLoader__.load(...)` 那一刻登记，
      // 文档就绪之后才启动。这里就是页面里那个加载器：记下入口，harness 再发 `DOMContentLoaded`
      // 让它启动（与「脚本在末尾」的真页面同一顺序），所以返回的真入口与以前一样。
      __ModuleLoader__: {
        load(entry) {
          captured = entry;
          sandbox.window.ioWorkbenchEntries.push(entry);
        },
      },
      ioWorkbenchEntries: [],
      localStorage: storage,
    },
    document: {
      // 先报 loading，由 harness 发 DOMContentLoaded——与页面「脚本在末尾」的顺序一致。
      readyState: 'loading',
      addEventListener(type, listener) {
        documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]);
      },
      createElement(tagName) {
        return {
          tagName,
          href: '',
          download: '',
          rel: '',
          click() {
            downloads.push({ tagName, download: this.download });
          },
        };
      },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    navigator: {
      clipboard: {
        writeText(text) {
          clipboard.push(String(text));
          return Promise.resolve();
        },
      },
    },
    Blob,
    URL: {
      createObjectURL() {
        return 'blob:serial-log';
      },
      revokeObjectURL() {},
    },
    // 页面里 URLSearchParams 是内置的；vm 沙箱只带 ECMAScript 内建，得显式给。
    URLSearchParams,
  };
  vm.runInNewContext(clientSource, sandbox, { filename: clientPath });
  // 加载器在文档就绪后才启动入口；这一步就是那个"就绪"。
  for (const listener of [...(documentListeners.get('DOMContentLoaded') ?? [])]) listener({ type: 'DOMContentLoaded' });
  assert.ok(captured, 'client.js must call window.__ModuleLoader__.load');
  return { entry: captured, sandbox, storage, clipboard, downloads };
}

export function createLocaleService() {
  const dictionaries = new Map();
  const registrations = [];
  const bound = new Map();
  let active = 'en';

  function translate(ns, key, params) {
    const dicts = dictionaries.get(ns);
    const template = dicts?.[active]?.[key] ?? dicts?.en?.[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
  }

  return {
    service: {
      register(ns, dicts) {
        const record = { ns, dicts, disposed: false };
        registrations.push(record);
        dictionaries.set(ns, dicts);
        return () => {
          if (record.disposed) return;
          record.disposed = true;
          if (dictionaries.get(ns) === dicts) dictionaries.delete(ns);
        };
      },
      bind(ns) {
        let t = bound.get(ns);
        if (!t) {
          t = (key, params) => translate(ns, key, params);
          bound.set(ns, t);
        }
        return t;
      },
    },
    registrations,
    dictionaries,
    setActive(locale) {
      active = locale;
    },
    translate(ns, key, params) {
      return translate(ns, key, params);
    },
  };
}

export function makeSocket(socketPath, calls, sockets) {
  const listeners = new Map();
  const socket = {
    path: socketPath,
    closed: false,
    sent: [],
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter(item => item !== listener));
    },
    send(data) {
      socket.sent.push(data);
    },
    close() {
      if (socket.closed) return;
      socket.closed = true;
      // lib/transport 按 sessionId 缓存一条流，收到 close/error 才把缓存丢掉；
      // 测试 socket 必须真的发出 close，否则“重开流”永远拿到旧的那一条。
      socket.emit('close', {});
    },
    emit(type, event) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
    },
    message(frame) {
      socket.emit('message', {
        data: typeof frame === 'string' ? frame : JSON.stringify(frame),
      });
    },
  };
  calls.push({ channel: 'websocket', endpoint: socketPath });
  sockets.push(socket);
  return socket;
}

export function makeRouter(overrides = {}) {
  let openCounter = 0;
  // A real Host reports the caller's project on every session-bearing answer.
  // The harness does the same so a test never has to restate it.
  const PROJECT_KEY = 'io-workbench-default';
  const withProjectKey = (action, result) => {
    if (result === null || typeof result !== 'object' || result.ok !== true) return result;
    const value = result.value ?? {};
    if (typeof value.projectKey === 'string') return result;
    if (action === 'sessions.list') {
      return { ...result, value: { projectKey: PROJECT_KEY, ...value } };
    }
    return result;
  };
  return {
    get openCount() {
      return openCounter;
    },
    async request({ endpoint, payload }) {
      if (Object.prototype.hasOwnProperty.call(overrides, endpoint)) {
        const handler = overrides[endpoint];
        const result = typeof handler === 'function' ? handler(payload) : handler;
        return Promise.resolve(result).then(value => withProjectKey(endpoint, value));
      }
      switch (endpoint) {
        // 端口列表与所有会话动作都按冻结动作名请求（G4）。
        case 'ports.list':
          return { ok: true, value: { ports: DEFAULT_PORTS } };
        case 'sessions.list':
          return { ok: true, value: { projectKey: PROJECT_KEY, sessions: [] } };
        case 'serial.open': {
          openCounter += 1;
          return {
            ok: true,
            value: {
              session: {
                id: `s${openCounter}`,
                path: payload.path,
                baudRate: payload.baudRate,
                kind: payload.kind,
                stableId: payload.stableId,
                state: 'connected',
              },
            },
          };
        }
        case 'sessions.close':
          return { ok: true, value: { sessionId: payload.sessionId, closed: true } };
        case 'serial.write':
          return { ok: true, value: { sessionId: payload.sessionId, bytesWritten: String(payload.data ?? '').length } };
        case 'ssh.open': {
          openCounter += 1;
          const label = `${payload.user}@${payload.host}`;
          return {
            ok: true,
            value: {
              session: {
                id: `ssh${openCounter}`,
                transport: 'ssh',
                host: payload.host,
                user: payload.user,
                port: payload.port,
                label,
                state: 'connected',
              },
            },
          };
        }
        case 'ssh.write':
          return { ok: true, value: { bytesWritten: String(payload.data ?? '').length } };
        case 'sessions.activate':
          return { ok: true, value: { activeSessionId: payload.sessionId ?? null, unreadCleared: [] } };
        default:
          return {
            ok: false,
            error: { code: 'serialLog/unknown-endpoint', message: `unknown ${endpoint}` },
          };
      }
    },
  };
}

export function sessionList(names = ['s1', 's2']) {
  return names.map(name => ({
    id: name,
    path: name === 's1' ? 'COM18' : 'COM15',
    baudRate: 115200,
    kind: name === 's1' ? 'native' : 'bridge',
    stableId: name === 's1' ? 'COM18' : 'COM15',
    state: 'connected',
  }));
}

export function sshSession(id = 'ssh-1', overrides = {}) {
  return {
    id,
    transport: 'ssh',
    host: 'buildbox.example',
    user: 'dev',
    port: 2222,
    label: 'dev@buildbox.example',
    state: 'connected',
    ...overrides,
  };
}

export function mixedSessionList() {
  return [...sessionList(['s1', 's2']), sshSession()];
}

export function socketFor(sessionId, kind, streamOptions) {
  const query = new URLSearchParams({ sessionId, ...(streamOptions?.query ?? {}) });
  return `${kind === 'ssh' ? SSH_TERMINAL_STREAM_PATH : SERIAL_LOG_STREAM_PATH}?${query.toString()}`;
}

/**
 * 传输接缝的测试实现（U23）：渲染层只经 `lib/transport.js` 拿三条能力，装配处再从
 * `ctx.connection` 上取它——所以测试把「让流打不开」这件事挂在 `connection.openStream`
 * 上，就等价于真实壳里桥接拒绝握手。
 *
 * 装配处（= 壳）把 `rpc` 接到 `connection.transport` 上，接缝只认这三个键。
 * 通道名只是测试记录的标签（生产壳的桥直接调 `rpc(action, params)`，没有 DSH 的 `/api` 通道）。
 */
export function transportSeamOf(connection) {
  // 接缝的对外签名是 `rpc(action, params, { signal })`（§4.1 信封由接缝自己组），装配处
  // （= 壳）照这个签名接上；测试把它记成与旧用例同形的 `{channel, endpoint, payload, signal}`。
  return {
    rpc: (action, params, options) => connection.rpc.call('shell', action, params, options?.signal),
    events: options => connection.openEvents?.(options),
    // lib/transport 的接缝按 `{sessionId, transport, query}` 一个请求对象调用。
    stream: request => connection.openStream(request?.sessionId, request),
  };
}

export function createHarness(options = {}) {
  const locales = createLocaleService();
  const injections = [];
  const slotRegistrations = [];
  const rightTabs = [];
  const openedTabs = [];
  const effects = [];
  const calls = [];
  const sockets = [];
  let insideInject = 0;

  const requester = options.router ?? makeRouter();
  const request = options.request ?? (requestOptions => requester.request(requestOptions));
  const connection = {
    rpc: {
      call(channel, endpoint, payload, signal) {
        calls.push({ channel, endpoint, payload, signal });
        return request({ channel, endpoint, payload, signal });
      },
    },
    openWebSocket(wsPath) {
      return makeSocket(wsPath, calls, sockets);
    },
    /** 接缝的数据面（§4.8 每会话一条）：与旧 `openWebSocket` 同源，只是由会话 id 寻址。 */
    openStream(sessionId, streamOptions) {
      return {
        socket: makeSocket(socketFor(sessionId, streamOptions?.transport, streamOptions), calls, sockets),
        close() {},
      };
    },
  };
  connection.transport = transportSeamOf(connection);
  // 独立主机壳：装配处从 preload 的 `connect()` 内核建接缝（与 client.js 的壳路径一致）。
  connection.kernel = { connect: () => connection.transport };

  const slots = {
    register(slotOptions, component) {
      if (insideInject !== 1) {
        throw new Error('slots.register must be called from inside slots.inject');
      }
      const record = { options: slotOptions, component, disposed: false };
      slotRegistrations.push(record);
      return () => {
        record.disposed = true;
      };
    },
    inject(name, callback) {
      injections.push(name);
      insideInject += 1;
      let disposal;
      try {
        disposal = callback();
      } finally {
        insideInject -= 1;
      }
      return () => {
        if (typeof disposal === 'function') disposal();
      };
    },
  };

  const sidebarRight = {
    mounted: null,
    openTab(kind) {
      openedTabs.push(kind);
    },
  };
  const sidebarRightTabs = {
    register(tabOptions) {
      const record = { options: tabOptions, disposed: false };
      rightTabs.push(record);
      return () => {
        record.disposed = true;
      };
    },
  };
  const ctx = {
    locale: locales.service,
    slots,
    connection,
    sidebarRight,
    sidebarRightTabs,
    shell: true,
    windowBridge: null,
    shellChrome: null,
    shellTheme: null,
    effect(callback, label) {
      const record = { label, disposed: false, cleanup: null };
      effects.push(record);
      const disposal = callback();
      record.cleanup = () => {
        if (record.disposed) return;
        record.disposed = true;
        if (typeof disposal === 'function') disposal();
      };
      return record.cleanup;
    },
  };

  return {
    ctx,
    locales,
    injections,
    slotRegistrations,
    rightTabs,
    openedTabs,
    effects,
    calls,
    sockets,
    requester,
  };
}

export function boot(options = {}) {
  const loaded = loadEntry(options.storage ?? null);
  assert.equal(typeof loaded.entry.factory, 'function');
  const react = options.react ?? fakeReact;
  const plugin = loaded.entry.factory((id) => {
    assert.equal(id, 'react');
    return react;
  });
  const harness = createHarness(options);
  plugin.apply(harness.ctx);
  const main = harness.slotRegistrations.find(({ options: slotOptions }) => slotOptions.name === 'main');
  assert.ok(main, 'apply must register the main panel');
  assert.equal(typeof main.options.inject, 'function');
  const injected = main.options.inject();
  assert.ok(injected.model, 'main inject must expose the port model');
  assert.ok(injected.logModel, 'main inject must expose the serial log model');
  return {
    ...loaded,
    ...harness,
    plugin,
    main,
    model: injected.model,
    logModel: injected.logModel,
  };
}

export async function prepare(booted) {
  await booted.model.refresh();
  await booted.logModel.refreshSessions();
  return booted;
}

export function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (typeof node === 'object') {
    if (node.type === 'style') return '';
    return textOf(node.props?.children ?? []);
  }
  return '';
}

export function flattenText(node) {
  return textOf(node).replace(/\s+/g, ' ').trim();
}

export function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  findAll(node.props?.children ?? [], predicate, out);
  return out;
}

export function hasClass(node, className) {
  const value = node?.props?.className;
  return typeof value === 'string' && value.split(/\s+/).includes(className);
}

export function byClass(node, className) {
  return findAll(node, item => hasClass(item, className));
}

export function singleton(records, predicate, label) {
  const matches = records.filter(predicate);
  assert.equal(matches.length, 1, `expected exactly one ${label}, found ${matches.length}`);
  return matches[0];
}

export function actionButton(tree, action, sessionId) {
  return singleton(
    findAll(tree, node => node.type === 'button'
      && node.props?.['data-dsl-action'] === action
      && (sessionId === undefined || node.props?.['data-dsl-session-id'] === sessionId)),
    () => true,
    `${action} button${sessionId === undefined ? '' : ` for ${sessionId}`}`,
  );
}

export function renderPanel(booted, locale = 'zh') {
  booted.locales.setActive(locale);
  const t = booted.locales.service.bind('serialLog');
  return {
    t,
    tree: booted.main.component({ t, model: booted.model, logModel: booted.logModel }),
  };
}

export function sessionById(snapshot, id) {
  return snapshot.sessions.find(session => session.id === id);
}

/**
 * 等到某个会话的静默值真的越过阈值。
 *
 * `streamSilentMs` 由 1 s ticker 采样，不是连续时钟：固定 sleep(3400) 在慢机上可能
 * 正好错过第 3 次采样（算出 2999.x ms → 返回 0），下一次采样要等到 4 s。这里按条件
 * 轮询，最多等 timeoutMs；超时返回最后一次读数，让调用方的断言照常红。
 */
export async function waitFor(predicate, { timeout = 2000, step = 10 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor: timed out after ${timeout}ms`);
    await new Promise((resolve) => { setTimeout(resolve, step); });
  }
}

export async function waitForStreamSilent(booted, sessionId, minimumMs = 3000, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let last = 0;
  for (;;) {
    last = sessionById(booted.logModel.getSnapshot(), sessionId)?.streamSilentMs ?? 0;
    if (last >= minimumMs) return last;
    if (Date.now() >= deadline) return last;
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

export function emitData(booted, sessionId, lines) {
  const socket = booted.sockets.find(item => item.path.includes(`sessionId=${sessionId}`));
  assert.ok(socket, `missing stream for ${sessionId}`);
  socket.message({ type: 'data', lines });
  return socket;
}
