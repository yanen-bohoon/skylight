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

  // U36：xterm 资产的同源基址。权威来源是 preload 的 kernel（`window.ioWorkbench.assets`），
  // 这里只给旧 preload 兜底——动态 import 与 <link> 读的是同一个基址。
  var shellSeam = window.ioWorkbench;
  if (shellSeam !== null && typeof shellSeam === 'object' && shellSeam.assets === undefined) {
    try {
      shellSeam.assets = Object.freeze({ vendorBase: './vendor/xterm' });
    } catch (error) {
      // contextBridge 对象不可扩展：preload 才是接缝，不因为兜底把整页带塌。
    }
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
    // U36 B11：P13 设备区在侧栏下层有自己的落点（高 180、可拖 120–320）。
    'shell.sidebar.devices': '#sh-device-slot',
    'shell.quit': '#sh-quit-slot',
  };

  var roots = new Map();
  var currentMount = null;

  /**
   * 截图驱动（U36）：`?drive=1` 时多挂一棵**同一份插件、同一个槽**的树，落点是一个隐藏
   * 探针节点（`#sh-tree-probe`），用来在真窗口里读出树模型（`buildSessionTree` 的分组/排序/
   * 缩进结果）。它不改任何被测状态：props 与真槽逐字同源，`render` 换成 JSON 快照。
   *
   * 只在驱动页存在；正常启动（没有这个查询串）时 `probe` 是 null，下面一律不生效。
   */
  var probe = window.__ioWorkbenchDriveProbe === true;
  var probeRoots = new Map();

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
      if (probe) mountProbe(name, Component, props);
      return function unmount() {
        if (roots.get(name) === root) roots.delete(name);
        try { root.unmount(); } catch (error) { /* 窗口关闭时根可能已卸载 */ }
      };
    },
  };

  // 顶栏 chip 不是 React 树的一部分（它在文档骨架里），接线状态经这一个入口落 DOM。
  //
  // 0040：侧栏折叠也在这里——按钮在文档骨架里，状态写在 body 的 `data-sh-sidebar`
  // （window.html 的样式只认这个标记）。折叠只在当前窗口内保持（模块变量），跨启动的
  // 持久化不在本卡范围。标签由面板经 `setSidebarLabels` 用加载器的 `t` 交进来，
  // 壳宿主自己不认识语言。
  var sidebarLabels = { collapse: '', expand: '' };
  var sidebarCollapsed = false;

  function applySidebarState() {
    var body = typeof document === 'undefined' ? null : document.body;
    if (body !== null && body !== undefined && body.dataset !== undefined) {
      body.dataset.shSidebar = sidebarCollapsed ? 'collapsed' : 'expanded';
    }
    var toggle = hostOf('#sh-sidebar-toggle');
    if (toggle !== null && toggle !== undefined) {
      toggle.setAttribute('aria-expanded', sidebarCollapsed ? 'false' : 'true');
      var label = sidebarCollapsed ? sidebarLabels.expand : sidebarLabels.collapse;
      if (typeof label === 'string' && label !== '') {
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
      }
    }
    var sidebar = hostOf('#sh-sidebar');
    if (sidebar !== null && sidebar !== undefined) {
      // 宽度归零以后它不再可交互：inert 让 Tab / 读屏也跳过（展开时移除）。
      if (sidebarCollapsed) {
        sidebar.setAttribute('inert', '');
        sidebar.setAttribute('aria-hidden', 'true');
      } else {
        sidebar.removeAttribute('inert');
        sidebar.removeAttribute('aria-hidden');
      }
    }
  }

  function toggleSidebar() {
    sidebarCollapsed = !sidebarCollapsed;
    applySidebarState();
  }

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

    /** 面板用注入的 `t` 给折叠按钮的两种标题；壳宿主只存字符串，不做语言判断。 */
    setSidebarLabels: function setSidebarLabels(collapseLabel, expandLabel) {
      sidebarLabels = {
        collapse: typeof collapseLabel === 'string' ? collapseLabel : '',
        expand: typeof expandLabel === 'string' ? expandLabel : '',
      };
      applySidebarState();
    },

    /** 折叠状态（只读）：给需要按折叠态调整的壳侧接线用；跨启动不持久化。 */
    isSidebarCollapsed: function isSidebarCollapsed() {
      return sidebarCollapsed;
    },
  };

  var sidebarToggle = hostOf('#sh-sidebar-toggle');
  if (sidebarToggle !== null && sidebarToggle !== undefined && typeof sidebarToggle.addEventListener === 'function') {
    sidebarToggle.addEventListener('click', toggleSidebar);
  }
  applySidebarState();

  /**
   * 把同一份组件用 `render → 普通对象` 再画一次，结果写成 JSON 交给驱动读。
   *
   * 只给树的槽挂（`shell.sidebar.tree`）：会话页/退出键的树形状驱动用不到，挂了也是白算。
   * 探针节点 `position:fixed;left:-10000px`，不参与布局，也不会被 `capturePage` 看见。
   */
  function mountProbe(name, Component, props) {
    if (name !== 'shell.sidebar.tree' || Component === null || typeof Component !== 'function') return;
    var host = hostOf('#sh-tree-probe');
    if (host === null) return;
    var collect = function collect(type, given, ...children) {
      var key = type !== null && typeof type === 'object' && typeof type.type === 'string' ? type.type : type;
      var own = given !== null && typeof given === 'object' ? given : {};
      var out = { t: typeof key === 'string' ? key : String(key), p: {}, c: [] };
      var names = Object.keys(own);
      for (var index = 0; index < names.length; index += 1) {
        var field = names[index];
        if (field === 'children' || field === 'ref' || typeof own[field] === 'function') continue;
        out.p[field] = own[field];
      }
      var flat = children.length === 1 && Array.isArray(children[0]) ? children[0] : children;
      out.c = flat.reduce(function flatten(list, child) {
        if (child === null || child === undefined || child === false) return list;
        if (Array.isArray(child)) return child.reduce(flatten, list);
        list.push(child);
        return list;
      }, []);
      return out;
    };
    var root = probeRoots.get(name);
    if (root === undefined) {
      root = ReactDOM.createRoot(host);
      probeRoots.set(name, root);
    }
    root.render(React.createElement(Component, Object.assign({}, props, { render: collect })));
  }

  window.ioWorkbenchShell = Object.freeze({ slots: slots, chrome: chrome });
})();
