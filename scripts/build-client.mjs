import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const clientPath = path.join(root, 'client.js');

/**
 * Generated client regions. The Client module is a single file loaded by the
 * DSH module loader, so real source modules are inlined at build time instead
 * of imported at runtime. Never edit a region between its markers by hand:
 * run `node scripts/build-client.mjs`.
 */
export const CLIENT_REGIONS = Object.freeze([
  Object.freeze({
    id: 'lib/i18n',
    file: 'client-src/lib/i18n.js',
  }),
  Object.freeze({
    id: 'lib/ui-runtime',
    file: 'client-src/lib/ui-runtime.js',
  }),
  Object.freeze({
    id: 'lib/panel-css',
    file: 'client-src/lib/panel-css.js',
  }),
  // U32：令牌桥（UI §7.5）。它把 `--dsw-*` 落到壳令牌，值来自 `shell/tokens.mjs`；
  // 插件的 `--dsl-*` 仍只由 `lib/panel-css` 定义。壳令牌的**唯一来源**是 `shell/tokens.mjs`
  // ——`shell/window.html` 的声明区是它的生成物，所以它必须自己也是生成区，壳与桥才不会两处漂移。
  Object.freeze({
    id: 'shell/tokens',
    file: 'shell/tokens.mjs',
  }),
  Object.freeze({
    id: 'lib/shell-tokens',
    file: 'client-src/lib/shell-tokens.js',
  }),
  Object.freeze({
    id: 'lib/no-model',
    file: 'client-src/lib/no-model.js',
  }),
  Object.freeze({
    id: 'lib/error-copy',
    file: 'client-src/lib/error-copy.js',
  }),
  Object.freeze({
    id: 'lib/text',
    file: 'client-src/lib/text.js',
  }),
  Object.freeze({
    id: 'lib/log-viewport',
    file: 'client-src/lib/log-viewport.js',
  }),
  Object.freeze({
    id: 'lib/log-copy',
    file: 'client-src/lib/log-copy.js',
  }),
  Object.freeze({
    id: 'ui/glyphs',
    file: 'client-src/ui/glyphs.js',
  }),
  Object.freeze({
    id: 'ui/log-view',
    file: 'client-src/ui/log-view.js',
  }),
  Object.freeze({
    id: 'ui/terminal-runtime',
    file: 'client-src/ui/terminal-runtime.js',
  }),
  Object.freeze({
    id: 'ui/terminal-input',
    file: 'client-src/ui/terminal-input.js',
  }),
  Object.freeze({
    id: 'ui/ui-state',
    file: 'client-src/ui/ui-state.js',
  }),
  Object.freeze({
    id: 'ui/terminal-view',
    file: 'client-src/ui/terminal-view.js',
  }),
  Object.freeze({
    id: 'ui/sheets',
    file: 'client-src/ui/sheets.js',
  }),
  Object.freeze({
    id: 'ui/cards',
    file: 'client-src/ui/cards.js',
  }),
  // U27：P4 行内改名（编辑器 + 极小的 pending 表）。`ui/tree` 的行组件把编辑器挂在名称格上，
  // 所以它必须排在 `ui/tree` 之前——生成区共用一个 factory 作用域，运行期看到的只有先后顺序。
  Object.freeze({
    id: 'ui/rename',
    file: 'client-src/ui/rename.js',
  }),
  // U30：P7 未分类清理（控制器 + 弹层）。`ui/tree` 读它的控制器与渲染，且它自己读
  // `ui/sheets` 的 `formatByteSize`，所以夹在两者之间。
  Object.freeze({
    id: 'ui/uncat-prune',
    file: 'client-src/ui/uncat-prune.js',
  }),
  // U25：P1 会话树（三层树 + 未分类 + 聚合徽标）。它在 `ui/panel` 之前登记：
  // 面板的生成区读 `createSessionTreeView`，两边共用一个 factory 作用域。
  Object.freeze({
    id: 'ui/tree',
    file: 'client-src/ui/tree.js',
  }),
  // U33：壳级事件面总装。它读 `ui/tree` 的 `applyTreeFrame`（真实 import，构建时剥掉），
  // 所以排在 `ui/tree` 之后、`ui/panel` 之前——面板读 `createShellWiring`。
  Object.freeze({
    id: 'ui/shell-wiring',
    file: 'client-src/ui/shell-wiring.js',
  }),
  // U26：P3 新建会话（弹层 + 乐观提交）。读 `model/port-list-model` 与 `model/ssh-profile-model`
  // 的那两份列表，所以排在这两个之后——生成区共用一个 factory 作用域，顺序只是可读性。
  Object.freeze({
    id: 'ui/new-session',
    file: 'client-src/ui/new-session.js',
  }),
  // U29：P6 关闭主机确认 + 退出中状态机 + P12 停止态。面板的生成区读它的
  // `createShutdownSurface` / `renderShutdownSheet`，所以排在 `ui/panel` 之前。
  Object.freeze({
    id: 'ui/shutdown',
    file: 'client-src/ui/shutdown.js',
  }),
  // 阶段 4：紧凑设备状态摘要（纯渲染；模型在 model/device-status-model）。
  Object.freeze({
    id: 'ui/device-status',
    file: 'client-src/ui/device-status.js',
  }),
  Object.freeze({
    id: 'ui/panel',
    file: 'client-src/ui/panel.js',
  }),
  Object.freeze({
    id: 'lib/settings-constants',
    file: 'client-src/lib/settings-constants.js',
  }),
  Object.freeze({
    id: 'lib/errors',
    file: 'client-src/lib/errors.js',
  }),
  Object.freeze({
    id: 'lib/values',
    file: 'client-src/lib/values.js',
  }),
  Object.freeze({
    id: 'lib/theme',
    file: 'client-src/lib/theme.js',
  }),
  Object.freeze({
    id: 'lib/snapshots',
    file: 'client-src/lib/snapshots.js',
  }),
  Object.freeze({
    id: 'lib/settings-helpers',
    file: 'client-src/lib/settings-helpers.js',
  }),
  Object.freeze({
    id: 'host/stream-paths',
    file: 'host/stream-paths.js',
  }),
  // U23：渲染层到主机的唯一接缝（`client-src/lib/transport.js`），以及它要读的那份冻结
  // 常量（`host/protocol.js`，SHARED_KERNEL）。常量表必须内联，接缝才不必自己抄一遍。
  Object.freeze({
    id: 'host/protocol',
    file: 'host/protocol.js',
  }),
  // 阶段 4：壳只读设备动作名（devices.list / devices.state）。Host 的 F7 能力声明与
  // 渲染层的设备状态模型读同一份名字；它是 L0 纯数据，不是公开动作表。
  Object.freeze({
    id: 'host/device-read-actions',
    file: 'host/device-read-actions.js',
  }),
  Object.freeze({
    id: 'lib/transport',
    file: 'client-src/lib/transport.js',
  }),
  // 壳（独立主机）的模型服务表：把面板的 DSH 路由方言翻成 §4.4 的冻结动作。它读
  // `host/protocol` 的动作族表，所以排在那份常量之后、插件入口之前。
  Object.freeze({
    id: 'lib/host-service-map',
    file: 'client-src/lib/host-service-map.js',
  }),
  Object.freeze({
    id: 'lib/model-constants',
    file: 'client-src/lib/model-constants.js',
  }),
  Object.freeze({
    id: 'lib/model-helpers',
    file: 'client-src/lib/model-helpers.js',
  }),
  Object.freeze({
    id: 'lib/model-normalizers',
    file: 'client-src/lib/model-normalizers.js',
  }),
  Object.freeze({
    id: 'lib/ssh-terminal-viewport-constants',
    file: 'client-src/lib/ssh-terminal-viewport-constants.js',
  }),
  Object.freeze({
    id: 'model/ssh-terminal-viewport',
    file: 'client-src/model/ssh-terminal-viewport.js',
  }),
  Object.freeze({
    id: 'model/serial-log-settings-store',
    file: 'client-src/model/serial-log-settings-store.js',
  }),
  Object.freeze({
    id: 'model/serial-log-history-store',
    file: 'client-src/model/serial-log-history-store.js',
  }),
  Object.freeze({
    id: 'model/serial-log-deleted-ledger',
    file: 'client-src/model/serial-log-deleted-ledger.js',
  }),
  Object.freeze({
    id: 'model/serial-log-device-store',
    file: 'client-src/model/serial-log-device-store.js',
  }),
  Object.freeze({
    id: 'model/port-list-model',
    file: 'client-src/model/port-list-model.js',
  }),
  // 阶段 4：壳侧设备状态的小投影模型（只读 devices.list / devices.state，2s 轮询）。
  // 它读共享动作名与 L0 设备词汇（六轴/绑定），不 import 任何 Host 服务。
  Object.freeze({
    id: 'model/device-status-model',
    file: 'client-src/model/device-status-model.js',
  }),
  Object.freeze({
    id: 'host/terminal-keys',
    file: 'host/terminal-keys.js',
  }),
  Object.freeze({
    id: 'host/project-scope',
    file: 'host/project-scope.js',
  }),
  Object.freeze({
    id: 'model/card-layout-state',
    file: 'client-src/model/card-layout-state.js',
  }),
  Object.freeze({
    id: 'model/ssh-profile-model',
    file: 'client-src/model/ssh-profile-model.js',
  }),
  Object.freeze({
    id: 'model/archive-viewer-model',
    file: 'client-src/model/archive-viewer-model.js',
  }),
  Object.freeze({
    id: 'model/history-browser-model',
    file: 'client-src/model/history-browser-model.js',
  }),
  Object.freeze({
    id: 'model/serial-log-viewport',
    file: 'client-src/model/serial-log-viewport.js',
  }),
  Object.freeze({
    id: 'model/session-view',
    file: 'client-src/model/session-view.js',
  }),
  Object.freeze({
    id: 'model/serial-log-model',
    file: 'client-src/model/serial-log-model.js',
  }),
  Object.freeze({
    id: 'model/ssh-terminal-model',
    file: 'client-src/model/ssh-terminal-model.js',
  }),
  Object.freeze({
    id: 'model/optimistic-ops',
    file: 'client-src/model/optimistic-ops.js',
  }),
]);

const OPEN = id => `    // @client-src:${id}`;
const CLOSE = '    // @client-src:end';

/**
 * U24（§8.2）：`client.js` 的加载器外壳（唯一一份源码；`client.js` 里是它的逐字生成物）。
 *
 * 壳没有 DSH 的模块加载器：`window.__ModuleLoader__` 由这个外壳自己装上，`factory` 的
 * `require` 只回答一个 `react`（没装 React 时用最小的叉形兜底，让页面至少画得出来）。
 * 渲染层到主机的路只有一条——`window.skylight`（`shell/preload.mjs` 暴露）交给
 * `client-src/lib/transport.js`，壳主进程再把 `rpc/events/stream` 转发给 `shell/bridge.mjs`；
 * 这里不许出现 URL、令牌或 fetch。
 *
 * 注意：模板是 `String.raw`，但 `$` 加花括号仍会被求值——模板里不要写那种片段。
 */
export const CLIENT_LOADER = String.raw`(function installShellLoader() {
  const shellPending = [];

  // U38：壳里的语言接缝。壳没有 DSH 宿主的 locale 服务，词典由插件在 apply 里用
  // register(NS, { en, zh }) 交进来；语言只看 navigator.language（zh* → zh，其余 en）。
  const shellDictionaries = new Map();
  function shellLanguage() {
    const language = typeof navigator === 'object' && navigator !== null && typeof navigator.language === 'string'
      ? navigator.language
      : '';
    return language.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en';
  }
  function shellFormat(template, params) {
    if (template === undefined || template === null) return '';
    if (params === undefined || params === null) return String(template);
    return String(template).replace(/\{(\w+)\}/g, (match, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match);
  }
  function shellLocale() {
    return {
      register(namespace, dictionaries) {
        if (dictionaries !== null && typeof dictionaries === 'object') {
          shellDictionaries.set(String(namespace), dictionaries);
        }
      },
      bind(namespace) {
        return function translate(key, params) {
          const dictionaries = shellDictionaries.get(String(namespace));
          const table = dictionaries === null || dictionaries === undefined ? undefined : dictionaries[shellLanguage()];
          const template = table !== null && typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, key)
            ? table[key]
            : key;
          return shellFormat(template, params);
        };
      },
    };
  }

  // 叉形兜底：没有 React 也要能挂上，否则壳里是一片白屏而不是一条错误。
  function fallbackReact() {
    const createElement = (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.flat(Infinity) },
    });
    const useConstant = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}];
    return {
      createElement,
      useState: useConstant,
      useRef: (value) => ({ current: value ?? null }),
      useEffect: () => {},
      useLayoutEffect: () => {},
      useSyncExternalStore: (subscribe, snapshot) => snapshot(),
      Fragment: 'fragment',
    };
  }
  function requireFor(pageRequire) {
    return function require(id) {
      // React 由页面给（壳里可以 window.requireForIoWorkbench 预置）；没有就用叉形兜底。
      if (typeof pageRequire === 'function') return pageRequire(id);
      if (id === 'react') return fallbackReact();
      throw new Error('client.js: no module "' + String(id) + '" in the shell loader');
    };
  }

  function shellLoad(entry) {
    if (entry === null || typeof entry !== 'object' || typeof entry.factory !== 'function') {
      throw new TypeError('client.js: an entry needs an id and a factory(require)');
    }
    shellPending.push(entry);
    return entry;
  }

  if (window.__ModuleLoader__ === undefined || typeof window.__ModuleLoader__.load !== 'function') {
    window.__ModuleLoader__ = { load: shellLoad };
  }
  // 入口一律记在 window.ioWorkbenchEntries 上（测试与页面都从这里看）；不覆盖已有的那一份。

  function shellStart(entry) {
    const plugin = entry.factory(requireFor(window.requireForIoWorkbench));
    const seam = window.skylight;
    const shellMode = seam !== null && typeof seam === 'object' && typeof seam.connect === 'function';
    // 渲染层到主机的唯一接缝：模型只认 rpc/events/stream，壳主进程决定它们怎么走。
    // kernel 是接缝内核（preload 的 connect 结果）；装配处（手写半）用它建
    // lib/transport 那份 seam（信封、首帧、游标、每会话一条都在那里判）。
    const shellImpl = shellMode ? seam.connect() : undefined;
    // U36 截图驱动：驱动页把一份驱动包挂在这里（视口内渲染并交回树快照）。
    // 它只多给一个 render 给树的槽，别的槽 props 逐字不变；正常启动时这里是 null。
    const drive = window.__ioWorkbenchDrive !== null && typeof window.__ioWorkbenchDrive === 'object'
      ? window.__ioWorkbenchDrive
      : null;
    // 驱动要"拔掉主机"时用的是壳自己那条 /events（断开后重连、崩溃判定照常跑），
    // 所以在这一层把连接留住；正常启动时这个键不存在。
    if (drive !== null && shellMode && shellImpl !== null && typeof shellImpl === 'object') {
      const opened = shellImpl.events;
      shellImpl.events = function drivenEvents(options) {
        const connection = opened.call(shellImpl, options);
        window.__u36EventSocket = connection !== null && typeof connection === 'object' ? connection : null;
        return connection;
      };
    }
    const shellConnection = {
      transport: shellImpl,
      kernel: shellMode ? { connect: () => shellImpl } : undefined,
    };
    // 壳侧宿主脚本（shell/host.mjs）实现真的 slots 与顶栏 chip；没有它就不是壳路径。
    const shellHost = window.ioWorkbenchShell;
    // 0041：外观状态由 shell/theme.js 在首帧前建立并挂在这里；DSH 形态没有这个键。
    const shellThemeStore = window.ioWorkbenchShellTheme;
    if (typeof plugin?.apply !== 'function') return;
    plugin.apply({
      effect(register) {
        if (typeof register === 'function') register();
      },
      locale: shellLocale(),
      connection: shellConnection,
      slots: shellHost !== null && typeof shellHost === 'object' && shellHost.slots !== null && typeof shellHost.slots === 'object'
        ? shellHost.slots
        : { inject() {}, register: () => ({}) },
      sidebarRight: { openTab: () => {} },
      sidebarRightTabs: { register: () => ({}) },
      windowBridge: shellImpl ?? null,
      shellChrome: shellHost !== null && typeof shellHost === 'object' ? shellHost.chrome ?? null : null,
      // 0041：只把形状完整的 store 交下去；壳模式之外一律没有（DSH 形态不显示外观区）。
      shellTheme: shellMode && shellThemeStore !== null && typeof shellThemeStore === 'object'
        && typeof shellThemeStore.getSnapshot === 'function'
        && typeof shellThemeStore.subscribe === 'function'
        && typeof shellThemeStore.setMode === 'function'
        ? shellThemeStore
        : null,
      shell: shellMode && shellHost !== null && typeof shellHost === 'object',
      // 驱动只补一个 render（树槽据此把同一份组件画成快照）与一个控制台句柄；没有驱动包时键不出现。
      ...(drive === null ? {} : { render: drive.render, control: drive.control }),
    });
  }

  // 入口在脚本执行时就进了队列，启动统一放在文档就绪之后：页面上的骨架不会被入口挤掉。
  let shellStarted = false;
  function shellStartAll() {
    if (shellStarted) return;
    shellStarted = true;
    window.ioWorkbenchEntries = shellPending.slice();
    for (const entry of shellPending) {
      try {
        shellStart(entry);
      } catch (error) {
        // 一个入口装不上不许带走整块骨架：顶栏还在，错误留在控制台。
        console.error('client.js: entry failed to start', error);
      }
    }
  }
  window.__ioWorkbenchStart = shellStartAll;
  // 就绪的判据只看文档：''window.addEventListener'' 在测试沙箱里不一定有，页面里也不该为它写第二套。
  const waitForDocument = document.readyState === 'loading' && typeof document.addEventListener === 'function';
  if (waitForDocument) document.addEventListener('DOMContentLoaded', shellStartAll);
  else shellStartAll();
})();
`;

/** 单行的再导出（多行 `import { … } from` 走上面的 import 分支，不能被它误伤）。 */
const RE_EXPORT = /^export\s*\{[^}]*\}\s*from\s*['"][^'"]+['"]\s*;?\s*$/;

/**
 * Strip module syntax and indent for inlining into the Client factory scope.
 *
 * 再导出（`export { a, b } from './x.js'`）不是 import：它把本文件没声明的名字交出去。生成区
 * 共用同一个 factory 作用域，所以只要那个声明模块**也被登记成生成区**（`host/protocol.js`
 * 对 `host/stream-paths.js` 就是这样），这些名字在内联后就已存在，再导出那一行直接删掉即可。
 * 不在这里做"继承名字"的判断：`inspectClientBundle` 的借名守卫会替我们检查。
 *
 * @param {string} source
 * @returns {string[]}
 */
export function renderRegion(source) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inImport = false;
  for (const line of lines) {
    if (inImport) {
      if (line.trimEnd().endsWith(';')) inImport = false;
      continue;
    }
    if (line.startsWith('import ')) {
      if (!line.trimEnd().endsWith(';')) inImport = true;
      continue;
    }
    // 再导出：名字由声明模块的生成区提供（见函数注释），这一行只需消失，不能原样内联
    // ——剥掉 `export ` 后会剩一句语法错误的 `{ a, b } from …`。
    if (RE_EXPORT.test(line)) continue;
    const stripped = line.startsWith('export ') ? line.slice('export '.length) : line;
    out.push(stripped === '' ? '' : `    ${stripped}`);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

/**
 * Words that are never a reference to a generated symbol: JavaScript keywords,
 * literals, and the globals the Client half is allowed to touch.
 */
const NOT_REFERENCES = new Set([
  'await', 'async', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
  'from', 'function', 'get', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null',
  'of', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
  'Array', 'ArrayBuffer', 'AbortController', 'AbortSignal', 'BigInt', 'Boolean', 'Buffer',
  'CustomEvent', 'DataView', 'Date', 'Error', 'Event', 'Float64Array', 'Function', 'Headers',
  'Infinity', 'Intl', 'JSON', 'KeyboardEvent', 'Map', 'Math', 'MouseEvent', 'MutationObserver',
  'NaN', 'Number', 'Object', 'Promise', 'Proxy', 'RangeError', 'Reflect', 'RegExp', 'Request',
  'ResizeObserver', 'Response', 'Set', 'String', 'Symbol', 'TextDecoder', 'TextEncoder',
  'TypeError', 'URL', 'URLSearchParams', 'Uint8Array', 'WeakMap', 'WeakSet', 'WebSocket',
  'alert', 'atob', 'btoa', 'cancelAnimationFrame', 'clearInterval', 'clearTimeout', 'confirm',
  'console', 'crypto', 'decodeURIComponent', 'document', 'encodeURIComponent', 'fetch',
  'getComputedStyle', 'globalThis', 'isFinite', 'isNaN', 'localStorage', 'matchMedia',
  'navigator', 'parseFloat', 'parseInt', 'performance', 'process', 'prompt', 'queueMicrotask',
  'requestAnimationFrame', 'sessionStorage', 'setInterval', 'setTimeout', 'structuredClone',
  'window',
]);

/** Replace string literals and comments so they cannot look like references. */
function maskNonCode(text) {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      out += ' ';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      index += 1;
      while (index < text.length && text[index] !== quote) {
        if (text[index] === '\\') index += 1;
        index += 1;
      }
      index += 1;
      out += ' ';
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/**
 * Names a line declares at factory scope. Regions are indented four spaces by
 * `renderRegion`, so anything deeper belongs to a nested block or a class body
 * (a class field is not a factory-scope binding).
 */
function factoryDeclarationOf(line) {
  const match = /^ {0,4}(?:export\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line);
  return match === null ? null : match[1];
}

/** Every identifier in `text` that is not a property access and not a keyword. */
function referencedIdentifiers(text) {
  const masked = maskNonCode(text);
  const names = new Set();
  const pattern = /(^|[^.\w$])([A-Za-z_$][\w$]*)/gm;
  let match;
  while ((match = pattern.exec(masked)) !== null) {
    if (!NOT_REFERENCES.has(match[2])) names.add(match[2]);
  }
  return names;
}

/**
 * Split the Client bundle into its generated regions and the hand-written code
 * that surrounds them. The `@esp-log` block is generated by
 * `scripts/sync-esp-log.mjs`, so it counts as generated too: a region may read
 * it, and a client-src module that redeclared its symbols would collide.
 *
 * @param {string} contents
 * @returns {{ hand: string[], generated: { id: string, lines: string[], startLine: number }[] }}
 */
export function splitClientBundle(contents) {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const hand = [];
  const generated = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (current !== null) {
      const closes = current.kind === 'src' ? CLOSE === line : /^ {4}\/\/ @esp-log:end/.test(line);
      if (closes) {
        current = null;
        continue;
      }
      current.lines.push(line);
      continue;
    }
    const sourceRegion = /^ {4}\/\/ @client-src:(?!end$)(\S+)\s*$/.exec(line);
    if (sourceRegion !== null) {
      current = { kind: 'src', id: sourceRegion[1], lines: [], startLine: index + 1 };
      generated.push(current);
      continue;
    }
    if (/^ {4}\/\/ @esp-log:generated/.test(line)) {
      current = { kind: 'esp', id: 'esp-log', lines: [], startLine: index + 1 };
      generated.push(current);
      continue;
    }
    hand.push(line);
  }
  return { hand, generated };
}

/**
 * Structural guards for the generated-region seam. `CONTEXT.md` states the
 * direction: the hand-written half may read generated symbols, generated
 * regions may not read hand-written ones. These two checks make that a build
 * failure instead of a convention.
 *
 * @param {string} contents Client bundle.
 * @returns {{ violations: { check: string, detail: string }[], declarations: number }}
 */
export function inspectClientBundle(contents) {
  const { hand, generated } = splitClientBundle(contents);
  const violations = [];

  const handDeclared = new Map();
  for (const line of hand) {
    const name = factoryDeclarationOf(line);
    if (name !== null && !handDeclared.has(name)) handDeclared.set(name, line.trim());
  }

  const owner = new Map();
  for (const region of generated) {
    for (const line of region.lines) {
      const name = factoryDeclarationOf(line);
      if (name === null) continue;
      if (handDeclared.has(name)) {
        violations.push({
          check: 'duplicate-declaration',
          detail: `"${name}" is declared by the hand-written half and by ${region.id}; the generated copy silently wins`,
        });
        continue;
      }
      if (owner.has(name)) {
        violations.push({
          check: 'duplicate-declaration',
          detail: `"${name}" is declared by ${owner.get(name)} and ${region.id}; the later one silently wins`,
        });
        continue;
      }
      owner.set(name, region.id);
    }
  }

  for (const region of generated) {
    if (region.id === 'esp-log') continue;
    const declared = new Set();
    for (const line of region.lines) {
      const name = factoryDeclarationOf(line);
      if (name !== null) declared.add(name);
    }
    const refs = referencedIdentifiers(region.lines.join('\n'));
    for (const name of refs) {
      if (declared.has(name) || owner.has(name)) continue;
      if (!handDeclared.has(name)) continue;
      violations.push({
        check: 'generated-reads-hand-written',
        detail: `${region.id} reads "${name}", which only the hand-written half declares`,
      });
    }
  }

  return { violations, declarations: handDeclared.size };
}

/**
 * Fill every generated region in the Client bundle.
 *
 * @param {string} contents
 * @param {Map<string, string>} sources region id -> module source
 * @returns {{ contents: string, changed: string[] }}
 */
export function buildClient(contents, sources) {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const changed = [];
  for (const region of CLIENT_REGIONS) {
    const source = sources.get(region.id);
    if (source === undefined) throw new Error(`missing source for region ${region.id}`);
    const openIndex = lines.indexOf(OPEN(region.id));
    if (openIndex < 0) throw new Error(`missing marker for region ${region.id}`);
    const closeIndex = lines.indexOf(CLOSE, openIndex + 1);
    if (closeIndex < 0) throw new Error(`missing closing marker after region ${region.id}`);
    const rendered = renderRegion(source);
    const current = lines.slice(openIndex + 1, closeIndex);
    if (current.join('\n') !== rendered.join('\n')) changed.push(region.id);
    lines.splice(openIndex + 1, closeIndex - openIndex - 1, ...rendered);
  }
  return { contents: lines.join('\n'), changed };
}

/**
 * 填生成区（`buildClient`）+ 换加载器外壳（U24）：`client.js` **整份**由构建产出。
 *
 * 外壳只换入口那一行与收尾那一行：`window.__ModuleLoader__.load({` → 先装壳的加载器再把入口
 * 交给它；`);
 *` → 把入口推进队列并启动。生成区与手写半之间的一切都有标记，所以这里只认边界，不猜结构。
 *
 * @param {string} contents 现有 `client.js`
 * @param {Map<string, string>} sources region id -> module source
 * @returns {{ contents: string, changed: string[] }}
 */
export function renderClient(contents, sources) {
  const filled = buildClient(contents, sources);
  const lines = filled.contents.split('\n');
  const head = lines.findIndex((line) => line.startsWith('window.__ModuleLoader__.load({'));
  if (head < 0) throw new Error('client.js: the loader entry (`window.__ModuleLoader__.load({`) is missing');
  let tail = -1;
  for (let index = lines.length - 1; index > head; index -= 1) {
    if (lines[index] === '});') { tail = index; break; }
  }
  if (tail < 0) throw new Error('client.js: the loader entry is not closed by `});`');

  const SHELL_MARKER = '// @client-generated: shell loader (scripts/build-client.mjs CLIENT_LOADER) — do not edit';
  const shell = [SHELL_MARKER, ...CLIENT_LOADER.trimEnd().split('\n')];
  const rewritten = [
    ...shell,
    '',
    // 入口原样交给自定义加载器：它登记进队列，由 `__ioWorkbenchStart` 在文档就绪后统一启动。
    'window.__ModuleLoader__.load({',
    ...lines.slice(head + 1, tail),
    '});',
    '',
    'window.__ioWorkbenchStart();',
  ];
  const changed = [...filled.changed];
  if (rewritten.join('\n') !== lines.join('\n')) changed.push('shell-loader');
  return { contents: rewritten.join('\n'), changed };
}

function readSources() {
  const sources = new Map();
  for (const region of CLIENT_REGIONS) {
    sources.set(region.id, fs.readFileSync(path.join(root, region.file), 'utf8'));
  }
  return sources;
}

/**
 * `readFileSync(clientPath, 'utf8')` 既不剥 BOM 也不认 UTF-16：BOM 会作为 U+FEFF 留在文本里，
 * 让「生成区已是最新」误判成真、文件原封不动；UTF-16 则连区域标记都匹配不上，只会抛一条
 * 与编码毫无关系的 `missing marker`。所以先按字节判一次，让报错直接说清是编码问题、构建修不了它。
 */
function assertClientIsUtf8Text(bytes) {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf8 BOM'
    : bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le BOM'
      : bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf16be BOM'
        : null;
  const kind = bom ?? (bytes.includes(0) ? 'NUL 字节（多半是 UTF-16）' : null);
  if (kind === null) return;
  throw new Error(
    `client.js 不是 UTF-8 文本（检测到 ${kind}）：构建不会修编码问题。`
    + '先用 git restore -- client.js 从 git 取回快照（或手动转成无 BOM 的 UTF-8），再重跑本轮构建',
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const bytes = fs.readFileSync(clientPath);
  assertClientIsUtf8Text(bytes);
  const current = bytes.toString('utf8');
  // 生成区与加载器外壳一起产出：`client.js` 整份由构建写，手改下一轮就会丢。
  const { contents, changed } = renderClient(current, readSources());
  if (changed.length === 0 && contents === current) {
    console.log('client.js generated regions already up to date');
  } else {
    // 生成区没变也要写回：工作副本可能被别的工具写成 CRLF，字节变了就是脏，
    // 这里统一成 UTF-8 / LF，免得下次只剩行尾噪声 diff。（BOM/UTF-16 走上面的报错分支。）
    fs.writeFileSync(clientPath, contents, 'utf8');
    console.log(changed.length === 0 ? 'client.js normalized to UTF-8 / LF' : `client.js rebuilt: ${changed.join(', ')}`);
  }

  const { violations } = inspectClientBundle(contents);
  if (violations.length > 0) {
    console.error(`\n${violations.length} seam violation(s):`);
    for (const violation of violations) console.error(`  [${violation.check}] ${violation.detail}`);
    console.error('\nGenerated regions may not read the hand-written half, and no factory-scope name may be declared twice.');
    process.exitCode = 1;
  }
}


