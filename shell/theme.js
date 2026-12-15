// 0041 壳外观状态（ShellTheme）：dark / light / system。
//
// 这个文件既是启动脚本也是状态源：它在 <head> 里同步执行（同源 self，符合 CSP），
// 先于样式与首帧读持久化选择与系统偏好，把解析后的主题落到文档根，避免启动时先闪
// 错主题；随后 Client 经加载器拿到的 `shellTheme` 就是这里的 store，设置弹层改它时
// 立即生效并持久化。
//
// 只属于桌面壳：DSH 插件形态不加载这个文件，主题继续由 DSH 宿主与 Client 的
// `isDshDarkTheme` 旧信号决定。
(function installShellTheme() {
  'use strict';

  var STORAGE_KEY = 'io-workbench.shell.appearance';
  var root = document.documentElement;

  /** 只接受三种模式；存储损坏或旧值一律回到 system。 */
  function normalizeMode(value) {
    return value === 'dark' || value === 'light' || value === 'system' ? value : 'system';
  }

  /** 系统深浅色：跟随 prefers-color-scheme；拿不到媒体查询时保持壳体原来的深色外观。 */
  var media = null;
  try {
    media = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  } catch (error) {
    media = null;
  }
  function systemPrefersDark() {
    return media !== null ? media.matches === true : true;
  }

  var mode = 'system';
  try {
    var stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'dark' || stored === 'light' || stored === 'system') mode = stored;
  } catch (error) {
    // 存储不可用：本次运行用默认 system，不改任何业务状态。
  }

  var resolved = 'dark';
  var snapshot = Object.freeze({ mode: mode, resolved: 'dark', isDark: true });
  var listeners = new Set();

  function resolveMode() {
    if (mode === 'dark') return 'dark';
    if (mode === 'light') return 'light';
    return systemPrefersDark() ? 'dark' : 'light';
  }

  /** body 上的深色标记：沿用 DSH 的 `data-ds-dark-theme`，让既有的深色终端/日志规则继续生效。 */
  function applyBody() {
    var body = document.body;
    if (body === null || body === undefined || typeof body.setAttribute !== 'function') return;
    if (resolved === 'dark') body.setAttribute('data-ds-dark-theme', '');
    else body.removeAttribute('data-ds-dark-theme');
  }

  /**
   * 验收修正：原生标题栏（Windows titleBarOverlay）跟着主题换底色和符号色。
   * 只在 Electron 壳里有这条通道；截图/浏览器打开时静默跳过。
   */
  function syncTitleBar() {
    try {
      var api = window.ioWorkbench;
      if (api !== null && api !== undefined && typeof api.titleBarTheme === 'function') {
        api.titleBarTheme(resolved);
      }
    } catch (error) {
      // 外观同步失败不影响页面本身的主题。
    }
  }

  /** 写文档根：data-sh-theme 是 isDshDarkTheme 的第一信号，color-scheme 管原生控件与滚动条。 */
  function apply() {
    resolved = resolveMode();
    if (root !== null && root !== undefined && typeof root.setAttribute === 'function') {
      root.setAttribute('data-sh-theme', resolved);
      root.style.colorScheme = resolved;
    }
    applyBody();
    syncTitleBar();
  }

  function publish() {
    var next = Object.freeze({ mode: mode, resolved: resolved, isDark: resolved === 'dark' });
    var changed = snapshot === null || snapshot.mode !== next.mode || snapshot.resolved !== next.resolved;
    snapshot = next;
    if (!changed) return;
    for (var listener of Array.from(listeners)) {
      try {
        listener();
      } catch (error) {
        // 一个订阅者出错不许打断主题切换。
      }
    }
  }

  function update() {
    apply();
    publish();
  }

  function getSnapshot() {
    return snapshot;
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return function unsubscribe() {};
    listeners.add(listener);
    return function unsubscribe() {
      listeners.delete(listener);
    };
  }

  /** 手动改模式：立即应用、持久化；system 下按当前系统偏好解析。 */
  function setMode(next) {
    var normalized = normalizeMode(next);
    if (normalized === mode) {
      update();
      return snapshot;
    }
    mode = normalized;
    try {
      window.localStorage.setItem(STORAGE_KEY, mode);
    } catch (error) {
      // 存不下也照样在当前窗口生效；下次启动回到默认 system。
    }
    update();
    return snapshot;
  }

  function onSystemChange() {
    // 手动模式忽略系统变化：只有 system 才重新解析。
    if (mode !== 'system') return;
    if (resolveMode() === resolved) return;
    update();
  }

  if (media !== null) {
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onSystemChange);
    else if (typeof media.addListener === 'function') media.addListener(onSystemChange);
  }

  // 先落根属性（body 还没解析时只落 documentElement），再发布第一份快照。
  apply();
  publish();

  // body 解析出来后补深色标记；监听器注册得比 client.js 的 DOMContentLoaded 更早。
  if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', applyBody, { once: true });
  } else {
    applyBody();
  }

  window.ioWorkbenchShellTheme = Object.freeze({
    storageKey: STORAGE_KEY,
    getSnapshot: getSnapshot,
    subscribe: subscribe,
    setMode: setMode,
  });
})();
