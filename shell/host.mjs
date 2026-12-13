// 壳侧宿主脚本（U33 B1）：把插件注册的槽真正挂到 P0 窗口文档上。
//
// 为什么需要它：`client.js` 是生成物，且被守卫禁止出现 `document.body` / `appendChild` /
// `createPortal` / JSX——那条守卫守的是「渲染层不自己造 DOM 外壳」，不是「壳不许挂载」。
// 所以 DOM 的两件事（找槽、建 React 根）留在壳这一侧，`client.js` 只经 `window.ioWorkbench`
// 把接缝与 slots 交下来。壳里用的是真 React（`shell/vendor/` 的 UMD 产物，页面直接 <script>），
// 不是第二套叉形渲染器——叉形兜底只留给 DSH 宿主之外的极端情况。
//
// 槽的映射只认这三个（UI 规格 §4.1 三段式：顶栏 / 侧栏 / 内容区）：
//   main                  → #sh-content-slot   会话页（P2）
//   shell.sidebar.tree    → #sh-tree-slot      三层会话树（P1）
//   shell.quit            → #sh-quit-slot      顶栏退出控件（P6 入口）
// 其余 DSH 槽（侧栏右页签、标题、头部按钮）在壳里没有落点，注册即忽略。
(function installShellHost() {
  'use strict';

  var React = window.React;
  var ReactDOM = window.ReactDOM;
  if (React === undefined || ReactDOM === undefined) {
    throw new Error('shell/host.mjs: React and ReactDOM UMD builds must load before this script');
  }

  // client.js 的加载器外壳从这里取 React：装了真 React 就不走叉形兜底。
  window.requireForIoWorkbench = function requireForIoWorkbench(id) {
    if (id === 'react') return React;
    if (id === 'react-dom') return ReactDOM;
    return undefined;
  };

  var MOUNT_TARGETS = {
    main: '#sh-content-slot',
    'shell.sidebar.tree': '#sh-tree-slot',
    'shell.quit': '#sh-quit-slot',
  };

  var roots = new Map();
  var currentMount = null;

  function hostOf(selector) {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
    return document.querySelector(selector);
  }

  var slots = {
    /** 与 DSH 的 slots.inject 同形：回调返回登记处的清理函数。 */
    inject: function inject(name, callback) {
      var previous = currentMount;
      currentMount = name;
      try {
        return callback();
      } finally {
        currentMount = previous;
      }
    },

    /** 与 DSH 的 slots.register 同形：`options.inject()` 给 props，组件画进对应槽。 */
    register: function register(options, Component) {
      var opts = options !== null && typeof options === 'object' ? options : {};
      var name = typeof opts.name === 'string' && opts.name !== '' ? opts.name : currentMount;
      var selector = MOUNT_TARGETS[name];
      if (selector === undefined) return function noop() {};
      var host = hostOf(selector);
      if (host === null) return function noop() {};
      // 真正挂上之后就撤掉静态骨架 / 「正在启动主机…」占位 / 静态退出键（B1 验收）。
      host.textContent = '';
      var root = ReactDOM.createRoot(host);
      var props = typeof opts.inject === 'function' ? opts.inject() : {};
      root.render(React.createElement(Component, props));
      roots.set(name, root);
      return function unmount() {
        if (roots.get(name) === root) roots.delete(name);
        try { root.unmount(); } catch (error) { /* 窗口关闭时根可能已卸载 */ }
      };
    },
  };

  // 顶栏 chip 不是 React 树的一部分（它在文档骨架里），接线状态经这一个入口落 DOM。
  var chrome = {
    setHostChip: function setHostChip(state, label) {
      var chip = hostOf('#sh-host-chip');
      if (chip !== null && chip.dataset !== undefined) chip.dataset.hostState = String(state === undefined ? '' : state);
      var text = hostOf('#sh-host-label');
      if (text !== null) text.textContent = String(label === undefined ? '' : label);
      if (typeof document !== 'undefined' && document.body !== null && document.body.dataset !== undefined) {
        document.body.dataset.hostState = String(state === undefined ? '' : state);
      }
    },
  };

  window.ioWorkbenchShell = Object.freeze({ slots: slots, chrome: chrome });
})();
