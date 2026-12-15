// 壳侧宿主脚本（U33 B1）：把插件注册的槽真正挂到 P0 窗口文档上。
//
// 为什么需要它：`client.js` 是生成物，且被守卫禁止出现 `document.body` / `appendChild` /
// `createPortal` / JSX——那条守卫守的是「渲染层不自己造 DOM 外壳」，不是「壳不许挂载」。
// 所以 DOM 的两件事（找槽、建 React 根）留在壳这一侧，`client.js` 只经 `window.ioWorkbench`
// 把接缝与 slots 交下来。壳里用的是真 React（`shell/vendor/` 的 UMD 产物，页面直接 <script>），
// 不是第二套叉形渲染器——叉形兜底只留给 DSH 宿主之外的极端情况。
//
// 槽的映射只认这几个（UI 规格 §4.1 三段式：顶栏 / 侧栏 / 内容区）：
//   main                  → #sh-content-slot   会话页（P2）
//   shell.topbar.actions  → #sh-topbar-actions 会话布局三键 + 设置（验收移到顶栏）
//   shell.sidebar.new     → #sh-sidebar-new-slot DSH 式「新会话」大按钮
//   shell.sidebar.tree    → #sh-tree-slot      三层会话树（P1）
//   shell.sidebar.sheet   → #sh-sidebar-sheet-slot 内联新建会话 / SSH 草稿卡
//   shell.sidebar.devices → #sh-device-slot    设备区（P13，收在侧栏底部的抽屉里）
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
    // 验收：会话布局三键 + 设置挂到壳顶栏，不再占终端一行。
    'shell.topbar.actions': '#sh-topbar-actions',
    // 验收（侧栏重排）：新会话段的大按钮。
    'shell.sidebar.new': '#sh-sidebar-new-slot',
    'shell.sidebar.tree': '#sh-tree-slot',
    // 验收：新建会话 / SSH 草稿内联在侧栏（与 DSH 插件同形，不是居中弹窗）。
    'shell.sidebar.sheet': '#sh-sidebar-sheet-slot',
    // 验收：布局三键下移到侧栏底部工具行。
    'shell.sidebar.tools': '#sh-sidebar-tools-slot',
    // 验收：P13 设备区收进侧栏底部的抽屉，落点仍是同一个槽。
    'shell.sidebar.devices': '#sh-device-slot',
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
  // 验收修正：桌面壳不再提供侧栏折叠（按钮已移除），这里只留 chip 的接线。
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

  /**
   * 验收（DSH 侧栏底部同形）：设备抽屉的开关只落在 DOM 上——展开态 `data-open` 归窗口骨架，
   * 客户端只负责往槽里画列表。默认收起，点底部那行向上展开。
   */
  (function bindDeviceDrawer() {
    var drawer = hostOf('#sh-device-drawer');
    var toggle = hostOf('#sh-device-toggle');
    if (drawer === null || toggle === null || typeof toggle.addEventListener !== 'function') return;
    var setOpen = function setOpen(open) {
      drawer.dataset.open = open ? 'true' : 'false';
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    var isOpen = function isOpen() { return drawer.dataset.open === 'true'; };
    toggle.addEventListener('click', function onClick(event) {
      if (event !== null && typeof event.stopPropagation === 'function') event.stopPropagation();
      setOpen(!isOpen());
    });
    // 浮动卡片：点卡片外面或按 Esc 收起（捕获阶段，行自己的点击先不拦）。
    if (typeof document !== 'undefined' && document !== null && typeof document.addEventListener === 'function') {
      document.addEventListener('click', function onAnyClick(event) {
        if (!isOpen()) return;
        var target = event !== null && typeof event === 'object' ? event.target : null;
        if (target !== null && typeof drawer.contains === 'function' && drawer.contains(target)) {
          // 设备行的 [连接] 会把新建会话卡放进侧栏：抽屉让位，不能盖住那张卡。
          if (typeof target.closest === 'function' && target.closest('[data-dsl-action="reusable-connect"]') !== null) {
            setOpen(false);
          }
          return;
        }
        setOpen(false);
      }, true);
      document.addEventListener('keydown', function onKey(event) {
        if (!isOpen()) return;
        if (event !== null && typeof event === 'object' && event.key === 'Escape') setOpen(false);
      });
    }
  })();

  /**
   * 验收（DSH 同款）：侧栏宽度可拖。宽度写在 `.sh-sidebar` 的行内 style 上（盖过
   * `--sh-sidebar-w`），拖动跟手、松手落 localStorage；双击回到默认宽度。
   */
  (function bindSidebarResizer() {
    var sidebar = hostOf('#sh-sidebar');
    var grip = hostOf('#sh-sidebar-resizer');
    if (sidebar === null || grip === null || typeof grip.addEventListener !== 'function') return;
    var KEY = 'io-workbench.shell.sidebar-width';
    var MIN = 240;
    var MAX = 560;
    var clamp = function clampWidth(value) {
      return Math.min(MAX, Math.max(MIN, Math.round(value)));
    };
    var apply = function applyWidth(width) {
      sidebar.style.width = clamp(width) + 'px';
    };
    var store = typeof window !== 'undefined' && window !== null ? window.localStorage : null;
    try {
      var saved = store === null || store === undefined ? NaN : Number(store.getItem(KEY));
      if (Number.isFinite(saved) && saved > 0) apply(saved);
    } catch (error) {
      // 存储被禁用：用默认宽度，拖拽本身照常。
    }
    var stopDrag = null;
    grip.addEventListener('mousedown', function onDown(down) {
      if (down === null || typeof down !== 'object' || down.button !== 0) return;
      if (typeof down.preventDefault === 'function') down.preventDefault();
      if (stopDrag !== null) stopDrag();
      var startX = down.clientX;
      var startWidth = sidebar.getBoundingClientRect().width;
      grip.dataset.resizing = 'true';
      var move = function onMove(event) {
        apply(startWidth + event.clientX - startX);
      };
      var up = function onUp() {
        grip.dataset.resizing = 'false';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        stopDrag = null;
        try {
          if (store !== null && store !== undefined) {
            store.setItem(KEY, String(Math.round(sidebar.getBoundingClientRect().width)));
          }
        } catch (error) {
          // 落盘失败不影响本次宽度。
        }
      };
      stopDrag = up;
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });
    grip.addEventListener('dblclick', function onDoubleClick() {
      if (store !== null && store !== undefined) {
        try { store.removeItem(KEY); } catch (error) { /* 同上 */ }
      }
      sidebar.style.width = '';
    });
  })();

  /**
   * 验收（DSH 同款）：顶栏左侧的侧栏开关。收起态记在 `body[data-sh-sidebar]` 上，
   * 侧栏宽度归零；状态落 localStorage，重启保留。
   */
  (function bindSidebarToggle() {
    var toggle = hostOf('#sh-sidebar-toggle');
    if (toggle === null || typeof toggle.addEventListener !== 'function') return;
    var KEY = 'io-workbench.shell.sidebar-collapsed';
    var apply = function applyCollapsed(collapsed) {
      if (typeof document === 'undefined' || document === null) return;
      document.body.dataset.shSidebar = collapsed ? 'collapsed' : 'expanded';
      toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      toggle.setAttribute('aria-label', collapsed ? '展开侧栏' : '收起侧栏');
    };
    var store = typeof window !== 'undefined' && window !== null ? window.localStorage : null;
    var collapsed = false;
    try {
      collapsed = store !== null && store !== undefined && store.getItem(KEY) === 'true';
    } catch (error) {
      collapsed = false;
    }
    apply(collapsed);
    toggle.addEventListener('click', function onClick() {
      collapsed = !collapsed;
      apply(collapsed);
      try {
        if (store !== null && store !== undefined) store.setItem(KEY, collapsed ? 'true' : 'false');
      } catch (error) {
        // 存储不可用不影响本次开合。
      }
    });
  })();

  window.ioWorkbenchShell = Object.freeze({ slots: slots, chrome: chrome });
})();
