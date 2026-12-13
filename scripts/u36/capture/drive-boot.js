/**
 * 驱动页的 boot 脚本（`<script src>`，**不是** module）：只在 U36 截图脚本里用。
 *
 * 它在 `shell/window.html` 的 React 之前同步执行，做两件事：
 *
 *   1. 主机桥：`window.ioWorkbench`（渲染层唯一接缝）。`rpc` / `events` / `stream` 转发给
 *      Electron 主进程（`preload-u36.mjs`），主进程按剧本回答。这**取代**了 preload 的那
 *      一条通道，而不是在它旁边加第二条——页面里 `ioWorkbench` 只有一个。
 *   2. 探针：`window.__ioWorkbenchDrive` 让 `shell/host.mjs` 多挂一棵同组件、同 props 的树
 *      （画成快照），驱动据此读出树模型；真槽里画的还是同一份组件。
 *
 * 为什么必须是同步脚本：它之后紧跟的 React / `host.mjs` / `client.js` 都是同步脚本，
 * `client.js` 在文档末尾立刻执行——接缝与探针必须在那一刻之前就位。
 */
(function bootDrive() {
  'use strict';

  var bridge = window.__u36Drive;
  if (bridge === null || typeof bridge !== 'object') return;

  /** 与 `shell/preload.mjs` 的 kernel 同形：`connect({url, token}) → {rpc, events, stream}`。 */
  function createChannel(channel) {
    var listeners = new Map();
    function emit(type, event) {
      var list = listeners.get(type) || [];
      list.slice().forEach(function call(listener) { listener(event); });
    }
    bridge.onChannel(channel, function onFrame(message) {
      if (message !== null && typeof message === 'object' && message.close === true) {
        emit('close', { code: message.code === undefined ? 1000 : message.code, reason: message.reason || '' });
        return;
      }
      emit('message', { data: typeof message === 'string' ? message : JSON.stringify(message) });
    });
    var socket = {
      readyState: 1,
      addEventListener: function addEventListener(type, listener) {
        var list = listeners.get(type) || [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener: function removeEventListener(type, listener) {
        var list = listeners.get(type) || [];
        listeners.set(type, list.filter(function keep(item) { return item !== listener; }));
      },
      send: function send(data) {
        bridge.send(channel + ':send', data);
      },
      close: function close() {
        bridge.send(channel + ':close');
        emit('close', { code: 1000, reason: '' });
      },
    };
    return { socket: socket, close: function close() { socket.close(); } };
  }

  // U36 B3 的驱动页镜像：启动失败走与生产 preload 同一条 `io-workbench:host-failed`
  // 通道；主进程（截图驱动）在页面加载完成后投递，这里补发给晚订阅的渲染层。
  var lastHostFailure = null;
  var hostFailureListeners = [];
  bridge.onChannel('io-workbench:host-failed', function onHostFailure(message) {
    lastHostFailure = message !== null && typeof message === 'object'
      ? Object.freeze({ code: typeof message.code === 'string' ? message.code : '', message: typeof message.message === 'string' ? message.message : '' })
      : Object.freeze({ code: '', message: '' });
    hostFailureListeners.slice().forEach(function call(listener) { listener(lastHostFailure); });
  });

  window.ioWorkbench = Object.freeze({
    // U36：与 `shell/preload.mjs` 同一条资产接缝——驱动页也在 shell/ 目录下，同源相对路径一致。
    assets: Object.freeze({ vendorBase: './vendor/xterm' }),
    connect: function connect() {
      return Object.freeze({
        /**
         * 与 `shell/preload.mjs` 的 `onHostFailed` 同一形状：已有那一条先补发一次。
         */
        onHostFailed: function onHostFailed(listener) {
          if (typeof listener !== 'function') return function off() {};
          if (lastHostFailure !== null) listener(lastHostFailure);
          hostFailureListeners.push(listener);
          return function off() {
            hostFailureListeners = hostFailureListeners.filter(function keep(item) { return item !== listener; });
          };
        },
        rpc: function rpc(action, params, options) {
          return bridge.rpc(action, params, { signal: options === undefined || options.signal === undefined ? null : true });
        },
        events: function events(options) {
          bridge.send('u36:subscribe', { kind: 'events', since: options && options.since, query: options && options.query });
          return createChannel('u36:events');
        },
        stream: function stream(options) {
          var channel = 'u36:stream:' + ((options && options.sessionId) || '');
          bridge.send('u36:subscribe', Object.assign({ kind: 'stream' }, options));
          return createChannel(channel);
        },
        onWindowEvent: function onWindowEvent() { return function off() {}; },
        windowCommand: function windowCommand() {},
      });
    },
  });

  // 渲染层的异常栈：步骤只看 DOM，"Illegal invocation" 这类只能从 error/unhandledrejection 拿栈。
  window.__driveErrors = [];
  window.addEventListener('error', function onError(event) {
    window.__driveErrors.push(String(event.error && event.error.stack ? event.error.stack : event.message));
  });
  window.addEventListener('unhandledrejection', function onRejection(event) {
    window.__driveErrors.push(String(event.reason && event.reason.stack ? event.reason.stack : event.reason));
  });

  // 探针包：树槽多一份 render（收成快照），以及一个把面板模型交出来的控制台句柄。
  var seen = [];
  window.__ioWorkbenchDriveProbe = true;
  window.__ioWorkbenchDrive = Object.freeze({
    render: function render(type, given) {
      var node = collect(type, given, Array.prototype.slice.call(arguments, 2));
      seen.push(node);
      if (seen.length > 8) seen.splice(0, seen.length - 8);
      return node;
    },
    control: Object.freeze({
      attach: function attach(models) { window.__u36Models = models; },
    }),
  });

  /** React 元素 → 普通对象（与 `host.mjs` 的探针同一形状）。 */
  function collect(type, given, children) {
    var key = type !== null && typeof type === 'object' && typeof type.type === 'string' ? type.type : type;
    var own = given !== null && typeof given === 'object' ? given : {};
    var out = { t: typeof key === 'string' ? key : String(key), p: {}, c: [] };
    Object.keys(own).forEach(function copy(field) {
      if (field === 'children' || field === 'ref' || typeof own[field] === 'function') return;
      out.p[field] = own[field];
    });
    out.c = children.reduce(function flatten(list, child) {
      if (child === null || child === undefined || child === false) return list;
      if (Array.isArray(child)) return child.reduce(flatten, list);
      list.push(child);
      return list;
    }, []);
    return out;
  }

  /** 驱动用的辅助：只调壳自己的方法（与真人点按钮落到同一个模型方法）。 */
  window.__u36OpenSettings = function openSettings() {
    if (window.__u36Models === null || window.__u36Models === undefined) return false;
    window.__u36Models.logModel.setSettingsOpen(true);
    return true;
  };

  /**
   * P10 查看器的入口（与历史行上的「查看」按钮落到同一个 `logModel.openLogViewer`）。
   *
   * 为什么走模型方法：按钮只在"Host 报有文件"时出现，而截图驱动的主机替身可以把
   * `logs.sessions` 答成有文件——两条路一样；驱动这里不复制界面逻辑，只递请求。
   */
  window.__u36OpenLogViewer = function openLogViewer(request) {
    const models = window.__u36Models;
    if (models === null || models === undefined || models.logModel === null || models.logModel === undefined) return false;
    void models.logModel.openLogViewer(request);
    return true;
  };

  /** 视口：内容区正好是 §10 写的数字（顶栏与侧栏仍按壳自己的布局）。 */
  var params = new URLSearchParams(window.location.search);
  var width = parseInt(params.get('w') || '1440', 10) || 1440;
  var height = parseInt(params.get('h') || '900', 10) || 900;
  document.documentElement.style.width = width + 'px';
  document.documentElement.style.height = height + 'px';

  /** 探针节点：树槽的同组件影子根落点（`shell/host.mjs` 在驱动页里才挂它）。 */
  function ensureProbe() {
    if (document.getElementById('sh-tree-probe') !== null) return;
    var node = document.createElement('div');
    node.id = 'sh-tree-probe';
    node.setAttribute('aria-hidden', 'true');
    node.style.cssText = 'position:fixed;left:-10000px;top:0;width:264px;height:1px;overflow:hidden;';
    document.body.appendChild(node);
  }

  window.__drive = Object.freeze({
    size: Object.freeze({ width: width, height: height }),
    ready: function ready() {
      if (document.readyState === 'loading') return false;
      ensureProbe();
      return document.getElementById('sh-tree-probe') !== null && typeof window.__ioWorkbenchStart === 'function';
    },
    /** 探针树的最新一份快照（真组件算出来的模型）。 */
    treeSnapshot: function treeSnapshot() {
      var node = seen.length > 0 ? seen[seen.length - 1] : null;
      function find(value) {
        if (value === null || typeof value !== 'object') return null;
        if (value.p !== null && value.p !== undefined && value.p['data-sh-tree'] === 'true') return value;
        for (var index = 0; index < value.c.length; index += 1) {
          var hit = find(value.c[index]);
          if (hit !== null) return hit;
        }
        return null;
      }
      var tree = find(node);
      return tree === null ? null : JSON.parse(JSON.stringify(tree, function drop(key, value) {
        return typeof value === 'function' ? undefined : value;
      }));
    },
    /**
     * 断开这条 `/events`（= 主机那一侧没了）。
     *
     * 不伪造任何帧：`socket.close()` 走接缝自己的 `close` 监听，之后的重连退避、
     * 重试上限与崩溃判定全由壳的接线照常跑（UI §11.8 / §4.3 连接策略）。
     */
    dropEvents: function dropEvents() {
      var opened = window.__u36EventSocket;
      if (opened === null || opened === undefined) return false;
      try {
        opened.close();
      } catch (error) {
        return false;
      }
      return true;
    },
  });
})();
