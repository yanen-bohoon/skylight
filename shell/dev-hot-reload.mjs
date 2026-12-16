import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * item 82：开发期热加载（`npm run dev`）。
 *
 * 壳窗口是 `loadFile('shell/window.html')` 的静态页面：界面源码在 `client-src/`，由
 * `scripts/build-client.mjs` 内联进 `client.js` 的生成区。开发时改一处文案要"手动构建 +
 * 重启应用"太慢，所以这里在**主进程**里挂一个 dev-only watcher：变更 → 防抖 150ms →
 * 子进程重建 `client.js` → `webContents.reloadIgnoringCache()`。
 *
 * 三条边界，任何一条都不许越过：
 *   - 只在 `app.isPackaged === false` 且命令行带 `--dev` 时启用；打包版与 `npm start`
 *     连一个 watcher 都不创建。
 *   - 只刷新渲染层，不重启主机：串口 / SSH 会话活在主机进程里，热加载不许把它们剪断。
 *   - 不引入运行时依赖：Node 自带 `fs.watch`（Windows 支持 recursive）。
 */

/** `npm run dev` 带上的开发开关；`npm start` 不带，所以后者永远不建 watcher。 */
export const DEV_ARG = '--dev';

/** 一次保存通常触发多个 fs 事件（rename + change），150ms 把同一轮编辑合成一次构建。 */
export const HOT_RELOAD_DEBOUNCE_MS = 150;

export const BUILD_SCRIPT_RELATIVE = 'scripts/build-client.mjs';

const ROOT_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string[]} argv */
export function hasDevArg(argv = process.argv) {
  return Array.isArray(argv) && argv.includes(DEV_ARG);
}

/**
 * 启用条件只有两个：未打包，且命令行带 `--dev`。
 *
 * `isPackaged` 必须**恰好**是 `false`：缺省（例如测试里的假 electron）与 `true` 都不启用。
 *
 * @param {{ argv?: string[], isPackaged?: boolean }} options
 */
export function devHotReloadEnabled({ argv = process.argv, isPackaged } = {}) {
  return isPackaged === false && hasDevArg(argv);
}

/**
 * 监听集（item 82）：`client-src/` 递归 + 三个壳源文件。
 * `client.js` 是构建产物，不在这里——构建写它不会再触发一轮 watcher。
 *
 * @param {string} root
 * @returns {{ directories: string[], files: string[] }}
 */
export function devHotReloadTargets(root = ROOT_DIRECTORY) {
  return {
    directories: [path.join(root, 'client-src')],
    files: ['shell/window.html', 'shell/theme.js', 'shell/host.mjs']
      .map((relative) => path.join(root, relative)),
  };
}

/**
 * 跑构建的可执行文件与 env。
 *
 * 与 `app/lock.mjs` 的 `defaultNodeExecutable` 同一口径：npm 启动时优先用真正的 `node.exe`
 * （`npm_node_execpath`）；直接 `electron shell/main.mjs --dev` 时 `process.execPath` 是
 * electron.exe，必须带 `ELECTRON_RUN_AS_NODE=1` 才按 Node 跑——否则会再开一个 GUI 应用。
 *
 * @param {{ versions?: object, execPath?: string, npmNodeExecPath?: string }} options
 * @returns {{ command: string, env: NodeJS.ProcessEnv }}
 */
export function clientBuildCommand({
  versions = process.versions,
  execPath = process.execPath,
  npmNodeExecPath = process.env.npm_node_execpath,
} = {}) {
  if (versions.electron === undefined) return { command: execPath, env: process.env };
  if (typeof npmNodeExecPath === 'string' && npmNodeExecPath !== '') {
    return { command: npmNodeExecPath, env: process.env };
  }
  return { command: execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } };
}

/**
 * 跑一次 `node scripts/build-client.mjs`，收 stdout / stderr 的尾部。
 *
 * 副作用（spawn）全部经参数注入，测试不用起真进程。结果形状：
 * `{ ok, code, signal, stdout, stderr, message }`；构建失败时 `ok:false`，调用方据此跳过刷新。
 *
 * @param {{ root?: string, spawnProcess?: Function, versions?: object, execPath?: string, npmNodeExecPath?: string }} options
 */
export function runClientBuild({
  root = ROOT_DIRECTORY,
  spawnProcess = spawn,
  versions = process.versions,
  execPath = process.execPath,
  npmNodeExecPath = process.env.npm_node_execpath,
} = {}) {
  const { command, env } = clientBuildCommand({ versions, execPath, npmNodeExecPath });
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnProcess(command, [path.join(root, BUILD_SCRIPT_RELATIVE)], {
        cwd: root,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        message: `构建进程没起来：${error?.message ?? error}`,
      });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, ...result });
    };
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    // 只留尾部：构建输出很短，但错误堆栈可能很长，第二轮构建不需要第一轮的全文。
    child.stdout?.on?.('data', (chunk) => { stdout = (stdout + String(chunk)).slice(-4000); });
    child.stderr?.on?.('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4000); });
    child.once?.('error', (error) => finish({
      ok: false,
      code: null,
      signal: null,
      message: `构建进程没起来：${error?.message ?? error}`,
    }));
    child.once?.('close', (code, signal) => finish({
      ok: code === 0,
      code,
      signal: signal ?? null,
      message: code === 0 ? '' : `构建失败（退出码 ${code ?? signal ?? '未知'}）`,
    }));
  });
}

/**
 * 建 watcher（不判断启用条件；启用条件在 `startDevHotReload`）。
 *
 * @param {{
 *   root?: string,
 *   resolveWindow?: () => ({ isAlive?: () => boolean, window?: { isDestroyed?: () => boolean, webContents?: object } } | null),
 *   debounceMs?: number,
 *   watch?: Function,
 *   build?: Function,
 *   log?: (message: string) => void,
 *   warn?: (message: string) => void,
 *   schedule?: (callback: Function, delay: number) => any,
 *   cancel?: (timer: any) => void,
 * }} options
 */
export function createDevHotReload({
  root = ROOT_DIRECTORY,
  resolveWindow = () => null,
  debounceMs = HOT_RELOAD_DEBOUNCE_MS,
  watch = fs.watch,
  build = runClientBuild,
  log = (message) => console.log(message),
  warn = (message) => console.warn(message),
  schedule = (callback, delay) => setTimeout(callback, delay),
  cancel = (timer) => clearTimeout(timer),
} = {}) {
  const targets = devHotReloadTargets(root);
  const watchers = [];
  let timer = null;
  let closed = false;
  let building = false;
  let queued = false;

  /** 壳窗口（`shell.main.mjs` 的 `shell.window()` 包一层）→ 可刷新的 webContents。 */
  const webContentsOf = (live) => {
    if (live === null || typeof live !== 'object') return null;
    if (typeof live.isAlive === 'function' && live.isAlive() === false) return null;
    const target = live.window !== undefined && live.window !== null ? live.window : live;
    if (target === null || typeof target !== 'object') return null;
    if (typeof target.isDestroyed === 'function' && target.isDestroyed() === true) return null;
    const contents = target.webContents;
    if (contents === null || typeof contents !== 'object') return null;
    if (typeof contents.isDestroyed === 'function' && contents.isDestroyed() === true) return null;
    if (typeof contents.reloadIgnoringCache !== 'function') return null;
    return contents;
  };

  const reloadWindow = () => {
    if (closed) return false;
    let live;
    try {
      live = resolveWindow();
    } catch (error) {
      warn(`[dev] 取窗口失败，跳过刷新：${error?.message ?? error}`);
      return false;
    }
    const contents = webContentsOf(live);
    // 窗口已关 / webContents 已销毁：什么都不做，更不许抛——watcher 比窗口活得久。
    if (contents === null) {
      log('[dev] 窗口已关闭或 webContents 已销毁，跳过刷新');
      return false;
    }
    try {
      contents.reloadIgnoringCache();
      log('[dev] 已刷新窗口');
      return true;
    } catch (error) {
      warn(`[dev] 刷新窗口失败：${error?.message ?? error}`);
      return false;
    }
  };

  const rebuildAndReload = async () => {
    if (closed) return;
    // 构建进行中又来了变更：记一笔，结束后再走一轮，绝不并发写 client.js。
    if (building) {
      queued = true;
      return;
    }
    building = true;
    log('[dev] 文件变更，重建 client.js…');
    let result;
    try {
      result = await build({ root });
    } catch (error) {
      result = { ok: false, message: `${error?.message ?? error}` };
    }
    building = false;
    if (closed) return;
    if (result?.ok !== true) {
      const detail = String(result?.stderr ?? '').trim()
        || String(result?.message ?? '').trim()
        || '(无输出)';
      warn(`[dev] 构建失败，本轮不刷新：${detail}`);
    } else {
      const summary = String(result?.stdout ?? '').trim() || 'client.js 已是最新';
      log(`[dev] ${summary}；刷新窗口`);
      reloadWindow();
    }
    if (queued) {
      queued = false;
      trigger();
    }
  };

  /** 防抖：同一轮保存的多个事件只换一次构建。 */
  const trigger = () => {
    if (closed) return;
    if (timer !== null) cancel(timer);
    timer = schedule(() => {
      timer = null;
      void rebuildAndReload();
    }, debounceMs);
    // 不让待执行的构建拖住 Electron 退出。
    timer?.unref?.();
  };

  const listen = (target, options) => {
    try {
      const watcher = watch(target, options, () => trigger());
      watcher?.on?.('error', (error) => {
        warn(`[dev] 监听失败：${target}：${error?.message ?? error}`);
      });
      watchers.push(watcher);
    } catch (error) {
      // 单个路径监听失败（文件暂缺 / 权限）不许带走整个 watcher。
      warn(`[dev] 监听失败：${target}：${error?.message ?? error}`);
    }
  };

  for (const directory of targets.directories) listen(directory, { recursive: true });
  for (const file of targets.files) listen(file, {});
  log(`[dev] 热加载已启用：监听 client-src/、shell/window.html、shell/theme.js、shell/host.mjs（防抖 ${debounceMs}ms）`);

  const close = () => {
    if (closed) return;
    closed = true;
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
    for (const watcher of watchers.splice(0)) {
      try {
        watcher?.close?.();
      } catch {
        // 已经关掉的 watcher 再关一次不是错误。
      }
    }
  };

  return Object.freeze({ close });
}

/**
 * 按 item 82 的启用条件启动 watcher；不满足时返回 `null`（调用方无需分支，也无需报错）。
 *
 * @param {{ argv?: string[], isPackaged?: boolean } & Parameters<typeof createDevHotReload>[0]} options
 */
export function startDevHotReload({ argv = process.argv, isPackaged, ...options } = {}) {
  if (!devHotReloadEnabled({ argv, isPackaged })) return null;
  return createDevHotReload(options);
}
