import { fileURLToPath } from 'node:url';
import {
  cancelledResult,
  deadlineExceededResult,
  failure,
  OPERATION_IN_PROGRESS_CODE,
} from '../host/operation-result.js';
import { ACTION_NAMES, TIMEOUTS } from '../host/protocol.js';
import { probeHostHealth, resolveHostDirectory, resolveLockPaths } from '../app/announce.mjs';
import { readDiscovery, waitForHost } from '../app/launch.mjs';
import { acquireInstance, buildHostSpawn, helloOnPipe, readLockFile } from '../app/lock.mjs';
import { createHostBridge } from './bridge.mjs';
import { startDevHotReload } from './dev-hot-reload.mjs';
import {
  classifyStreamPayload,
  EVENTS_FLOW_LIMITS,
  FrameCredit,
  isCloseEnvelope,
  normalizeFlowLimits,
  payloadByteLength,
  STREAM_FLOW_LIMITS,
} from './frame-flow.js';
import {
  EVENTS_CHANNEL,
  RPC_CANCEL_CHANNEL,
  RPC_CHANNEL,
  STREAM_ACK_CHANNEL,
  SUBSCRIBE_CHANNEL,
  streamChannelOf,
  UNSUBSCRIBE_CHANNEL,
} from './ipc-channels.mjs';
import { SHELL_LIGHT_TOKENS, SHELL_TOKENS } from './tokens.mjs';
import { PRODUCT_NAME, migrateUserDataDirectory, prepareElectronShell } from './userdata-migration.mjs';

export { PRODUCT_NAME, migrateUserDataDirectory };

/**
 * 桌面壳的主进程（冻结契约 a00db21 §1、§2.1、§4.3、§4.8）。
 *
 * 只做三件事：发现/拉起主机 → 开窗 → 转发。**启动逻辑一行都不复制**：L1–L5 住在
 * `app/lock.mjs`（管道即锁、接管前提、spawn）与 `app/launch.mjs`（就绪三证、发现文件）里，
 * 壳只按顺序调它们。壳自己回答两个壳专属的问题：这一次该不该开窗（`--shell=never|auto`），
 * 以及窗口 × 走到 P6 的哪一步。
 *
 * Electron 是**注入**的（默认 `import('electron')`）：本单元不安装它，所以所有 Electron 调用
 * 都收在 `createElectronShell` 一个函数里，测试给假模块。
 */

/**
 * 产品身份（item 83 改名 Skylight）：窗口标题、应用名、AppUserModelId 与任务栏图标都从这里取。
 * 中文名「明窗」；仓库目录名与远程仓库 URL 不跟着改。
 * `PRODUCT_NAME` 与 `migrateUserDataDirectory` 实现在 `shell/userdata-migration.mjs`，
 * 这里重新导出保持既有 import 面不变。
 */
export const APP_USER_MODEL_ID = 'local.skylight';

/** §4.3：`app/main.mjs` 只认一个壳开关，默认 `auto`。 */
export const SHELL_MODES = Object.freeze(['never', 'auto']);

/** P6 的四个去处（UI §4.1 窗口 ×、§4.3 S1）。**没有** "kill" 这种出口。 */
export const WINDOW_ROUTES = Object.freeze({
  CLOSE: 'close',
  MINIMIZE: 'minimize',
  SHUTDOWN: 'shutdown',
  CANCEL: 'cancel',
});

/**
 * §4.4 A：动作名只从冻结动作表的 HOST 族取（G4），壳里不另写一份字面量表。
 * 认不出名字就抛——说明契约里已经没有这个动作，让它炸在装配处，而不是发一条没人认得的请求。
 */
const actionNamed = (name) => {
  const found = ACTION_NAMES.HOST.find((action) => action === name);
  if (found === undefined) throw new Error(`shell/main.mjs: ${name} is not in the frozen host action table (§4.4 A)`);
  return found;
};
/** `host.window.show`：主机叫窗的入口（`--shell=auto` 之后的那一次 spawn 由服务端完成）。 */
export const WINDOW_SHOW_ACTION = actionNamed('host.window.show');
const HOST_SHUTDOWN_ACTION = actionNamed('host.shutdown');
/** 数"有没有 agent 在用"：§4.8 订阅表里唯一的会话列表动作。 */
const SESSIONS_LIST_ACTION = 'sessions.list';

export const SHELL_FAILED_CODE = 'host/shell-failed';

/**
 * 窗口 × 与顶栏 ⏻ 的入口名。U29：两处进的是渲染层**同一个** P6 状态机，所以入口名
 * 和渲染层（`client-src/ui/shutdown.js` 的 `SHUTDOWN_ENTRY`）必须是同一组字符串。
 */
export const WINDOW_ENTRY = Object.freeze({ POWER: 'power', WINDOW_CLOSE: 'window-close' });

/**
 * 壳主进程与渲染层之间的两条**窗口**通道（U29）。
 *
 * - `skylight:window`（主进程 → 渲染层）：窗口 × 需要进 P6 时，主进程序发这条事件，
 *   渲染层用**同一个**状态机打开确认。窗口 × 因此不是一个本地出口：`'shutdown'` 之外的三条
 *   出口（直接关 / 收起 / 取消）照样由 `createCloseRouter` 决定。
 * - `skylight:window-command`（渲染层 → 主进程）：渲染层自己的动作（最小化、真关窗）。
 *   它不是 `/rpc`：不携带任何主机动作名，也**不是**关主机的路——关主机只有 `host.shutdown`。
 */
export const WINDOW_CHANNEL = 'skylight:window';
export const WINDOW_COMMAND_CHANNEL = 'skylight:window-command';
export const WINDOW_COMMANDS = Object.freeze({ MINIMIZE: 'minimize', CLOSE: 'close' });

/**
 * 外观 → 原生标题栏（Windows titleBarOverlay）的通道。
 *
 * 白色系统标题栏是验收里被点名的那一条：窗口改成 `titleBarStyle: 'hidden'` 后，最小化/
 * 最大化/关闭作为 overlay 画在自绘顶栏的右端；overlay 的底色/符号色只有主进程能设，
 * 所以渲染层的 `shell/theme.js` 在每次落主题后把 `dark|light` 发过来，主进程按同一套
 * `shell/tokens.mjs` 换色。它不是主机协议的一部分，也不携带任何主机动作名。
 */
export const TITLEBAR_THEME_CHANNEL = 'skylight:titlebar-theme';

/** overlay 的底色只跟顶栏走，取当前色板的 `--sh-bg-sidebar`；符号色取二级文字。 */
export function titleBarOverlayFor(theme) {
  const palette = theme === 'light' ? SHELL_LIGHT_TOKENS : SHELL_TOKENS;
  const titlebarHeight = Number.parseInt(SHELL_TOKENS['--sh-titlebar-h'], 10) || 48;
  return {
    color: palette['--sh-bg-sidebar'],
    symbolColor: palette['--sh-text-2'],
    // 比顶栏矮 1px：原生按钮不盖住顶栏底部那条发丝线。
    height: Math.max(0, titlebarHeight - 1),
  };
}

/** 主进程侧应用 overlay 配色；非 Windows / 不支持该 API 时静默跳过。 */
function applyTitleBarOverlay(target, theme) {
  if (target === null || typeof target?.setTitleBarOverlay !== 'function') return;
  try {
    target.setTitleBarOverlay(titleBarOverlayFor(theme));
  } catch {
    // 换色失败不影响窗口与主题本身。
  }
}

/**
 * U36 B3：启动失败只有一条通道能把它送到 P12（`skylight:host-failed`，主进程 → 渲染层）。
 *
 * 为什么必须有它：`host/start-failed` 只在主进程里产生（`ensureHost` 的失败信封），而 P12 的
 * `{code} · {message}` 位读的是渲染层拿到的错误。没有这条通道时，主机没起来的窗口只有一片
 * 「正在启动主机…」——码与消息永远为空。载荷逐字就是失败信封的 `{code, message}`，不加工。
 */
export const HOST_FAILED_CHANNEL = 'skylight:host-failed';

/**
 * `/rpc` 转发只认冻结信封的键（§4.1 `{action, params, client}`）。渲染层经 preload 会把
 * 通道原语（`requestId` / `deadlineMs` / `window`）一起带过来，那些**不进**主机——操作号与
 * 期限由主进程按 IPC 请求号另走 HTTP 头，不进请求体。
 */
const RPC_ENVELOPE_KEYS = Object.freeze(['action', 'params', 'client']);

export function rpcRequestFrom(options) {
  const source = options !== null && typeof options === 'object' ? options : {};
  const request = {};
  for (const key of RPC_ENVELOPE_KEYS) {
    if (source[key] !== undefined) request[key] = source[key];
  }
  return request;
}

/**
 * 命令行里的壳开关。出现别的值就在装配期报错——静默当成 `auto` 会让"`never` 里冒出第二个
 * 窗口"变成一次没人注意的行为变化（§4.3 只认两个值）。
 *
 * @param {string[]} argv
 * @returns {'never'|'auto'}
 */
export function shellModeFrom(argv = []) {
  let mode = 'auto';
  for (const arg of argv) {
    if (typeof arg !== 'string' || !arg.startsWith('--shell=')) continue;
    const value = arg.slice('--shell='.length);
    if (!SHELL_MODES.includes(value)) {
      throw new TypeError(`shell/main.mjs only knows --shell=never|auto (got --shell=${value})`);
    }
    mode = value;
  }
  return mode;
}

/**
 * §4.1 `/events` 查询串里的壳那两个键：`?shellPid=<pid>&window=open|hidden`。
 * `since` 与 `client=shell` 由传输接缝与 `shell/bridge.mjs` 加，壳只带这两个。
 *
 * @param {{ shellState: () => { pid: number|null, windowOpen: boolean } }} options
 * @returns {{ shellPid: number, window: 'open'|'hidden' }}
 */
export function eventsQuery({ shellState }) {
  const state = shellState();
  return {
    // shellPid 是**主机**进程的 pid（§4.3 `host/shell.pid`）：主机用它认"哪个壳在看"。
    shellPid: Number.isInteger(state.pid) ? state.pid : process.pid,
    window: state.windowOpen === true ? 'open' : 'hidden',
  };
}

/**
 * 渲染层的传输内核：把 `shell/bridge.mjs` 绑上壳拿到的 `{url, token}`。
 *
 * `client-src/lib/transport.js` 只认这个形状（`connect({url, token})` 交出 `{rpc, events, stream}`），
 * 根令牌因此只出现在这一处——渲染层换不了实现，也就换不掉第二条路。
 */
export function createShellBridge({ bridge, url, token }) {
  if (bridge === null || typeof bridge !== 'object' || typeof bridge.connect !== 'function') {
    throw new TypeError('createShellBridge needs shell/bridge.mjs createHostBridge(...)');
  }
  return Object.freeze({
    connect: (discovery) => bridge.connect(
      discovery !== null && typeof discovery === 'object' && discovery.url !== undefined
        ? { url: discovery.url, token: discovery.token }
        : { url, token },
    ),
  });
}

/**
 * 窗口 × 的路由（§4.3 S1 / UI §4.1 / A7）：无 agent 在用时直接关；有 agent 在用时三选一
 * （收起 / 连主机一起关 / 取消）。
 *
 * 选「连主机一起关」时**不在这里发** `host.shutdown`：它要先进同一个 P6 确认 → 退出中状态机
 * （进度、P0 只读、60s 超时都由渲染层那份状态机管）。所以路由器只把决定交出去（`shutdownHost`），
 * 由壳的渲染通道打开 P6；真正的 `host.shutdown` 由那一条路发出，`client.kind` 仍由壳通道定。
 * 这条路仍然**没有** "kill" 这种出口——本地杀进程永远不会出现。
 */
export function createCloseRouter({ agentSessions, askNative, shutdownHost, warn = () => {} }) {
  const decide = async () => {
    const busy = await countOf(agentSessions, warn);
    if (busy === 0) return WINDOW_ROUTES.CLOSE;
    let choice;
    try {
      choice = await askNative({ choiceSet: [WINDOW_ROUTES.MINIMIZE, WINDOW_ROUTES.SHUTDOWN, WINDOW_ROUTES.CANCEL] });
    } catch (error) {
      // 弹不出来 = 没人做过决定：取消，绝不替人"顺手关掉"。
      warn(`[shell] 关闭确认弹层失败，按取消处理：${error?.message ?? error}`);
      return WINDOW_ROUTES.CANCEL;
    }
    if (choice === WINDOW_ROUTES.SHUTDOWN) {
      // 交给渲染层的 P6：它进的是与 ⏻ 同一个确认与退出中状态机（S1 的"人选了一起关才进 S2"）。
      const opened = await shutdownHost({ entry: WINDOW_ENTRY.WINDOW_CLOSE });
      if (opened !== true) {
        // 打不开确认（窗口没了 / 还没加载完）就**不能**替人关主机：留在原地并说清楚。
        warn('[shell] 窗口 × 选了一起关，但渲染层的退出确认没打开；主机没有被动过');
      }
      return WINDOW_ROUTES.SHUTDOWN;
    }
    return choice === WINDOW_ROUTES.MINIMIZE ? WINDOW_ROUTES.MINIMIZE : WINDOW_ROUTES.CANCEL;
  };
  return Object.freeze({
    route: decide,
    /** 顶栏 ⏻ 与窗口 × 是同一个确认（UI §4.1：关闭 = P6，等同 ⏻）。 */
    routePower: decide,
  });
}

async function countOf(agentSessions, warn) {
  try {
    const value = await agentSessions();
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch (error) {
    // 数不出来就按"有人在用"处理：多问一次，好过替人把 agent 的端口剪断。
    warn(`[shell] 查不到 agent 会话数，按有人用处理：${error?.message ?? error}`);
    return 1;
  }
}

/**
 * `host.window.show` 的去抖（§4.3 表末两行）：已 attached → 只回 `spawned:false` 并置前
 * （壳自己置前，主机不遥控窗口，所以这里**不 spawn**）；未 attached 且距上次 spawn **超过
 * 30s** → spawn 一次；30s 内重复调用只回 `spawned:false`。spawn 失败 → `host/shell-failed`，
 * 并且**这次也算一次 spawn**，否则每次点击都快重试一遍刚失败的拉起。
 *
 * 「窗口已开」的判据是 `attached()`（壳自己看得见的那个窗口），**不是** `shellState().windowOpen`：
 * 后者是壳报给主机的状态，用它的返回值判会让第一次`window.show`就得出"已经开着"。
 *
 * @param {{
 *   shellState: () => { attached: boolean, pid: number|null, windowOpen: boolean },
 *   spawnShell: (options: object) => Promise<{ show?: Function }>,
 *   now?: () => number,
 *   debounceMs?: number,
 *   attached?: () => boolean,
 *   liveWindow?: () => ({ focus?: () => void } | null),
 *   warn?: (message: string) => void,
 * }} options
 */
export function createWindowShow({
  shellState,
  spawnShell,
  now = Date.now,
  debounceMs = TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS,
  attached = () => false,
  liveWindow = () => null,
  warn = () => {},
}) {
  let lastSpawnAt = null;
  const answer = (spawned) => ({ ok: true, value: { ...shellState(), spawned } });
  return Object.freeze({
    async show() {
      // 已 attached（或壳自己的窗口已经开着）：置前一次，`spawned:false`——这里不许再拉一个窗口。
      if (shellState().attached === true || attached() === true) {
        liveWindow()?.focus?.();
        return answer(false);
      }
      const at = now();
      if (lastSpawnAt !== null && at - lastSpawnAt < debounceMs) return answer(false);
      lastSpawnAt = at;
      try {
        const shell = await spawnShell({ reason: 'window-show' });
        shell?.show?.();
        return answer(true);
      } catch (error) {
        warn(`[shell] 窗口拉起失败：${error?.message ?? error}`);
        return failure(SHELL_FAILED_CODE, `窗口拉起失败：${error?.message ?? error}`);
      }
    },
    lastSpawnAt: () => lastSpawnAt,
  });
}

/**
 * §4.8 启动序列的第 1–4 步，全部是调用而不是实现：
 *
 *   1–2  `app/lock.mjs` 的 `acquireInstance`（L1 管道 hello → L2 判死 → L3 spawn → L4 就绪）
 *   3    `app/launch.mjs` 的发现文件（`{url, token}`，root token 只有壳持有）
 *   4    `waitForHost` 再校验一次 pid/protocol（§4.8 第 4 步）
 *
 * 壳拉主机一律 `--shell=never`（§4.3 L3）：主机 ready 之后绝不再 spawn 一个壳。
 */
export async function ensureHost({
  pipe,
  lockFile,
  now = Date.now,
  sleep,
  warn = () => {},
  hello = helloOnPipe,
  readLock = readLockFile,
  probeHealth = probeHostHealth,
}) {
  const acquired = await acquireInstance({
    pipe,
    lockFile,
    now,
    warn,
    shellMode: 'never',
    spawn: buildHostSpawn(),
    hello,
    readLock,
    probeHealth,
    ...(sleep === undefined ? {} : { sleep }),
  });
  if (acquired.ok === false) return acquired;
  const discoveryFile = typeof acquired.hello?.discoveryFile === 'string' && acquired.hello.discoveryFile !== ''
    ? acquired.hello.discoveryFile
    : null;
  // 附着分支只回 `{hello, pid}`：地址要从 hello 指的发现文件（第 3 步）读，不能拿空串去问 /health。
  const discovery = acquired.discovery ?? (discoveryFile === null
    ? null
    : await readDiscovery(discoveryFile, { attempts: 2, ...(sleep === undefined ? {} : { sleep }) }));
  const checked = await waitForHost({
    url: acquired.url ?? discovery?.url ?? '',
    hello: acquired.hello,
    ...(discoveryFile === null ? {} : { discoveryFile }),
    probeHealth,
    ...(sleep === undefined ? {} : { sleep }),
  });
  if (checked.ok === false) return checked;
  const live = discovery ?? checked.discovery;
  if (live === null || live === undefined || typeof live.url !== 'string' || typeof live.token !== 'string') {
    return failure('host/start-failed', '主机回应正常，但发现文件缺失（起来了却没发通告）', {
      details: { reason: 'no-discovery' },
    });
  }
  return { ok: true, mode: acquired.mode, pid: acquired.pid, url: live.url, token: live.token, discovery: live };
}

/**
 * 壳主进程的组合根。
 *
 * 外部世界全部注入（管道 hello、/health、发现文件、桥接、窗口、时钟），所以测试不用改被测
 * 逻辑；生产路径不给的都用真实现。
 */
export function createShellHost({
  argv = process.argv,
  directory = resolveHostDirectory(),
  pipe,
  lockFile,
  now = Date.now,
  sleep,
  warn = (message) => console.warn(message),
  hello,
  readLock,
  probeHealth,
  resolveHost,
  bridge = createHostBridge({}),
  spawnShell,
  showWindow,
  shellStateProvider,
}) {
  const shellMode = shellModeFrom(argv);
  const paths = resolveLockPaths({ directory });
  const pipePath = pipe ?? paths.pipe;
  const lockPath = lockFile ?? paths.lockFile;
  /**
   * §4.3 `host/shell{attached,pid,windowOpen}`：主机自己的字段，壳只读它来去抖与拼查询串。
   * `shellStateProvider` 只给真 Electron 用（窗口的存活由它说了算），测试走 `setHostShellState`。
   */
  let shellState = shellStateProvider === undefined
    ? Object.freeze({ attached: false, pid: null, windowOpen: false })
    : shellStateProvider;
  const readState = () => (typeof shellState === 'function' ? shellState() : shellState);
  let window = null;
  let ready = null;
  let launching = null;
  let launched = null;

  const windowAlive = () => window !== null && (typeof window.isAlive !== 'function' || window.isAlive() !== false);
  const markWindow = (next) => {
    window = next;
    // 状态由外部给（真 Electron）时，窗口与否归那个 provider 说，壳不覆盖它。
    if (typeof shellState !== 'function') shellState = Object.freeze({ ...shellState, windowOpen: windowAlive() });
  };
  const kernel = () => createShellBridge({ bridge, url: ready?.url, token: ready?.token });
  const callHost = async (action, params) => {
    if (ready === null) return failure('host/not-running', '主机还没起来，没有可用的连接');
    return kernel().connect({ url: ready.url, token: ready.token }).rpc(action, params, {});
  };

  const router = () => createCloseRouter({
    warn,
    agentSessions: async () => {
      const answer = await callHost(SESSIONS_LIST_ACTION, {});
      if (answer.ok !== true) return 0;
      const sessions = Array.isArray(answer.value?.sessions) ? answer.value.sessions : [];
      return sessions.filter((session) => session?.openedBy === 'agent').length;
    },
    askNative: (ask) => (typeof showWindow === 'function' ? showWindow(ask) : WINDOW_ROUTES.CANCEL),
    // 窗口 × 选「连主机一起关」：交到渲染层的 P6（与 ⏻ 同一个状态机），不在这里发 host.shutdown。
    shutdownHost: ({ entry }) => {
      const liveWindow = windowAlive() ? window : null;
      const sender = liveWindow !== null && liveWindow.events !== null && typeof liveWindow.events === 'object'
        ? liveWindow.events
        : null;
      if (sender === null || typeof sender.send !== 'function') return false;
      // 生产 `spawnShell` 的 `events.send` 返回是否真的送到；窗口已销毁时如实报 false，
      // 别让调用方以为确认已经打开（对外行为不变，失败路径本来就只有一行 warn）。
      return sender.send(WINDOW_CHANNEL, { action: 'open-shutdown-confirm', entry }) === true;
    },
  });

  const windowShow = createWindowShow({
    now,
    warn,
    debounceMs: TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS,
    shellState: readState,
    attached: windowAlive,
    liveWindow: () => (windowAlive() ? window : null),
    spawnShell: async (options) => {
      // 壳永远是 `--shell=never` 拉起来的那一个：开窗不改变壳开关，主机不因此再拉一个壳。
      const shell = await spawnShell({ shellMode: 'never', mode: shellMode, ...options });
      markWindow(shell);
      return shell;
    },
  });

  const resolve = resolveHost ?? (() => ensureHost({
    pipe: pipePath,
    lockFile: lockPath,
    now,
    sleep,
    warn,
    hello,
    readLock,
    probeHealth,
  }));

  return Object.freeze({
    shellMode,
    ready: () => ready,
    shellState: readState,
    /** 主机报的 `host/shell{attached,pid,windowOpen}`（或测试里的初值）：壳只读它。 */
    setHostShellState(next) {
      if (next === null || typeof next !== 'object') return shellState;
      shellState = Object.freeze({
        attached: next.attached === true,
        pid: Number.isInteger(next.pid) ? next.pid : null,
        windowOpen: next.windowOpen === true,
      });
      return shellState;
    },
    async launch() {
      // 启动只跑一次：主机已经在跑时再来一个调用者，回的是这一次的结果，不是第二次启动。
      if (launched !== null) return launched;
      if (launching !== null) return launching;
      launching = (async () => {
        const acquired = await resolve();
        if (acquired?.ok === false) return acquired;
        ready = acquired;
        if (typeof shellState !== 'function') shellState = Object.freeze({ ...shellState, pid: acquired.pid });
        // 人双击壳：主机由壳拉（`--shell=never`），主机绝不再 spawn 壳（否则双壳，§4.3）。
        if (shellMode === 'never') {
          return { ok: true, mode: acquired.mode, pid: acquired.pid, url: acquired.url, shell: 'never' };
        }
        // §4.3 M7：主机 ready 之后 spawn 一次；已 attached 或「壳自己的窗口已经开着」才跳过。
        // `windowOpen` 不参与判断：它是壳报给主机的状态，拿它判会让每个新主进程都以为窗口已有。
        const skip = readState().attached === true || windowAlive() === true;
        if (skip) {
          return { ok: true, mode: acquired.mode, pid: acquired.pid, url: acquired.url, shell: 'skipped' };
        }
        const opened = await windowShow.show();
        if (opened.ok === false) return opened;
        if (typeof shellState !== 'function') shellState = Object.freeze({ ...shellState, attached: true });
        return { ok: true, mode: acquired.mode, pid: acquired.pid, url: acquired.url, shell: 'spawned' };
      })();
      launched = launching;
      return launching;
    },
    /** 主机侧的 `host.window.show`（§4.3 去抖）。 */
    windowShow: () => windowShow.show(),
    eventsQuery: () => eventsQuery({ shellState: readState }),
    bridge: kernel,
    routeClose: () => router().route(),
    routePower: () => router().routePower(),
    shutdown: (reason = 'window-close') => callHost(HOST_SHUTDOWN_ACTION, { reason, client: { kind: 'shell' } }),
    window: () => window,
  });
}

// ------------------------------------------------------- Electron（唯一一处，U36 才装它）

/** §4.8 启动序列第 5 步：`/events?since=0&client=shell&shellPid=<pid>&window=open`。 */
export const EVENTS_SINCE = 0;

/**
 * 主进程往渲染层送帧的统一出口。窗口关闭/重载后 WebContents 已经销毁，`send` 会同步抛
 * `TypeError: Object has been destroyed`；主进程没有窗口级异常兜底，一抛就弹未捕获异常框
 * 并拖住退出。先查 isDestroyed，再兜住「检查后到 send 之间刚好销毁」的竞态，返回是否送达。
 */
function sendToSender(sender, channel, payload) {
  if (sender === null || typeof sender !== 'object') return false;
  if (typeof sender.isDestroyed === 'function' && sender.isDestroyed() === true) return false;
  if (typeof sender.send !== 'function') return false;
  try {
    sender.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * 真 Electron 的壳：开窗、窗口钩子、IPC 握手。本单元不安装 Electron——缺了就抛一条说清
 * "缺什么、谁负责装"的错误，而不是一句 `MODULE_NOT_FOUND`。
 *
 * 渲染进程拿到的是**主机的 `{url, pid}`**：根令牌不出主进程，`/rpc` 与 `/events` 由 preload
 * 经 `skylight:rpc` / `skylight:events` 转发（`shell/preload.mjs`）。窗口 × 先问路由：
 * `close` 才真关，`shutdown` 交给主机（S2），`cancel` 什么都不做——绝不静默杀进程。
 */
export async function createElectronShell({
  electron,
  argv = process.argv,
  showConfirm,
  launchHost,
  spawnShell,
  // F2：一次渲染层 RPC 的等待上限（测试注入短值；生产用 protocol.js 的缺省）。
  rpcDeadlineMs = TIMEOUTS.RPC_DEADLINE_MS,
  // F4：按订阅（sender + channel）记的 IPC 在途字节水位。生产用默认值；测试注入短上限
  // 才能在几帧内走到「额度用尽」的分支。
  streamFlow = STREAM_FLOW_LIMITS,
  eventsFlow = EVENTS_FLOW_LIMITS,
  // 测试注入假 carrier/bridge 用；生产不传，走真实的 createHostBridge。
  bridge = createHostBridge({}),
  warn = (message) => console.warn(message),
} = {}) {
  const api = electron ?? await import('electron').catch(() => {
    throw new Error(
      'shell/main.mjs needs Electron, and this build has none installed. Install it in the packaging step '
      + '(U36) and start the app with `electron shell/main.mjs`; tests inject a fake electron module instead.',
    );
  });
  const { app, BrowserWindow, ipcMain } = api;
  /**
   * 验收（2026-12-15）：关窗即退出应用并结束主机，**不弹确认**。
   * 生产入口不注入 showConfirm；窗口 × 的 close 处理器自己收工，不再经过选择器。
   * 这个缺省值只给仍会调 routeClose 的测试/旧入口一个不弹框的答案。
   */
  const closeWithoutAsking = async () => WINDOW_ROUTES.SHUTDOWN;
  // 0041 持久化：Chromium 的 localStorage 是批量落盘的，用户刚切完外观就退出时这一笔
  // 可能还在内存里；退出前同步刷一次 DOM storage，保证「重启保留」不取决于切完等了几秒。
  let storageFlushed = false;
  const flushStorage = () => {
    if (storageFlushed) return;
    storageFlushed = true;
    try {
      api.session?.defaultSession?.flushStorageData?.();
    } catch {
      // 刷盘失败不改变退出行为：本次选择仍在当前窗口生效。
    }
  };
  app.on?.('before-quit', flushStorage);
  // 每条 skylight:subscribe 都会开一条主机 WS；订阅生命周期必须跟发送方 webContents 绑定：
  // 窗口关闭/销毁、页面重载（主 frame 导航）、应用退出、同一通道重复订阅时都要把旧 carrier
  // 关掉并摘掉 message/close 监听。否则主机迟到的帧/关闭帧会打到已销毁的 WebContents 上抛
  // Object has been destroyed，或旧订阅继续往重载后的页面重复推帧。
  const subscriptionsBySender = new Map();
  /**
   * F4 的观测面：只给测试与自测记录读，不进 UI/MCP/CLI。
   *
   * `maxOutstandingBytes` 是全部已声明 credit 的订阅里出现过的最大在途字节；按设计
   * 它不应超过 `max(高水位, 单帧)`。`streamDropped*` 是主进程为了保住内存真的没有
   * 转发给渲染层的帧/行——恢复快照会把仍留在 Host 缓冲里的行补回来，所以这个计数
   * 不等于用户永久丢失的行数，后者只认 Host 自己在快照/`dropped` 帧里报的数。
   */
  const subscriptionDiagnostics = {
    maxOutstandingBytes: 0,
    streamThrottleEpisodes: 0,
    streamResubscribes: 0,
    streamDroppedFrames: 0,
    streamDroppedBytes: 0,
    streamDroppedLines: 0,
    eventsBackpressureCloses: 0,
  };
  const streamLimits = normalizeFlowLimits(streamFlow, STREAM_FLOW_LIMITS);
  const eventsLimits = normalizeFlowLimits(eventsFlow, EVENTS_FLOW_LIMITS);
  const closeCarrier = (carrier) => {
    try {
      if (typeof carrier?.socket?.close === 'function') carrier.socket.close();
      else if (typeof carrier?.close === 'function') carrier.close();
    } catch {
      // 连接已经断了：close 只是收尾，失败不影响退出。
    }
  };
  // 与相邻的 removeEventListener/closeCarrier 同口径：sender 正常不会因销毁抛错，
  // 但收尾路径不该被一次摘监听失败拖崩（受限代理/未来 Electron 实现都可能抛）。
  const removeSenderListener = (sender, type, listener) => {
    try {
      sender?.removeListener?.(type, listener);
    } catch {
      // 摘监听失败不改变“订阅已收尾”的事实。
    }
  };
  const releaseSubscription = (sub) => {
    if (sub.released === true) return;
    sub.released = true;
    const bucket = subscriptionsBySender.get(sub.sender);
    if (bucket !== undefined) {
      bucket.entries.delete(sub);
      if (sub.subscribeId !== null) bucket.byId.delete(sub.subscribeId);
      if (bucket.entries.size === 0) {
        subscriptionsBySender.delete(sub.sender);
        removeSenderListener(sub.sender, 'destroyed', bucket.onDestroyed);
        removeSenderListener(sub.sender, 'did-start-navigation', bucket.onNavigate);
      }
    }
    try {
      sub.detach?.();
      sub.socket?.removeEventListener?.('message', sub.onMessage);
      sub.socket?.removeEventListener?.('close', sub.onClose);
    } catch {
      // 摘监听失败也不让退出路径崩。
    }
    sub.detach = null;
    closeCarrier(sub.carrier);
    sub.carrier = null;
    sub.socket = null;
  };
  /**
   * F2：在飞的渲染层 RPC 与它们的取消信号。
   *
   * requestId 是 preload 生成（或调用方复用）的那个号：它既是主进程 `AbortController` 的键，
   * 也是转发给主机的 HTTP 操作号。取消通道/窗口销毁/导航/退出都只做一件事——abort 这把
   * controller；fetch 断开后主机侧按操作类别收尾（烧录不 kill，等它写完）。
   */
  const pendingRpcs = new Map();
  let rpcSequence = 0;
  const abortPendingRpc = (entry, reason) => {
    if (entry === null || entry === undefined || entry.abortReason !== null) return false;
    entry.abortReason = reason;
    const deadline = reason === 'deadline';
    entry.controller.abort(Object.assign(new Error(`rpc ${reason}`), {
      name: deadline ? 'TimeoutError' : 'AbortError',
      // 取消/期限都复用既有的 session/aborted（不改错误码族）；结果里的 cancelled/timeout
      // 顶层标记与 details.reason 才是调用方区分两种终态的依据。
      code: 'session/aborted',
    }));
    return true;
  };
  const abortSenderRpcs = (sender) => {
    for (const entry of pendingRpcs.values()) {
      if (entry.sender === sender) abortPendingRpc(entry, 'caller');
    }
  };
  const abortAllRpcs = () => {
    for (const entry of pendingRpcs.values()) abortPendingRpc(entry, 'caller');
  };
  const cleanupSender = (sender) => {
    // RPC 可能没有订阅桶（只调一次动作的页面），先按 sender 取消在飞请求。
    abortSenderRpcs(sender);
    const bucket = subscriptionsBySender.get(sender);
    if (bucket === undefined) return;
    subscriptionsBySender.delete(sender);
    removeSenderListener(sender, 'destroyed', bucket.onDestroyed);
    removeSenderListener(sender, 'did-start-navigation', bucket.onNavigate);
    const entries = [...bucket.entries];
    bucket.entries.clear();
    for (const sub of entries) releaseSubscription(sub);
  };
  const cleanupAllSubscriptions = () => {
    for (const sender of [...subscriptionsBySender.keys()]) cleanupSender(sender);
  };
  const trackSender = (sender) => {
    const existing = subscriptionsBySender.get(sender);
    if (existing !== undefined) return existing;
    const bucket = {
      entries: new Set(),
      // F5：按 preload 给的 subscribeId 精确定位一条订阅；legacy（未声明 subscribeId）
      // 不进这张表，仍按通道替换与 sender 生命周期收尾。
      byId: new Map(),
      onDestroyed: () => cleanupSender(sender),
      onNavigate: (details, _url, _isInPlace, legacyIsMainFrame) => {
        // Electron 44 把导航参数收进第一个参数（event 对象自身）；旧签名把 isMainFrame
        // 放第 4 位，且第一参不带这两个字段。只有**两个字段都缺失**才回退第 4 参——
        // 依据 undefined 判断，别再被“第一参恒为对象”骗出一个永远走不到的分支。
        if (details?.isSameDocument === true || details?.isMainFrame === false) return;
        if (details?.isSameDocument === undefined && details?.isMainFrame === undefined
          && legacyIsMainFrame === false) {
          return;
        }
        cleanupSender(sender);
      },
    };
    subscriptionsBySender.set(sender, bucket);
    sender.on?.('destroyed', bucket.onDestroyed);
    sender.on?.('did-start-navigation', bucket.onNavigate);
    return bucket;
  };
  app.on?.('before-quit', cleanupAllSubscriptions);
  // F2：应用退出时在飞 RPC 统一按调用方取消收尾；主机的 finish 类操作（烧录/关闭）自己收。
  app.on?.('before-quit', abortAllRpcs);
  let ready = null;
  let windowOpen = false;
  // `pid` 是**壳自己**的 pid（§3.2 `shell.pid`）：主机拿它认"哪个壳在看"。不是主机 pid——
  // 主机 pid 在 `host.status.host.pid` 里，另一个字段。
  const live = () => ({ attached: windowOpen, pid: process.pid, windowOpen });

  // 应用名、userData 迁移与 whenReady 的顺序收在 prepareElectronShell 里（与真实 Electron 集成测试共用）。
  await prepareElectronShell({ app, productName: PRODUCT_NAME, warn });
  app.requestSingleInstanceLock?.();
  app.setAppUserModelId?.(APP_USER_MODEL_ID);

  const shell = createShellHost({
    argv,
    showWindow: showConfirm ?? closeWithoutAsking,
    // 主机状态由壳自己记：`/events` 的 `shellPid/window` 与 `host.window.show` 的去抖都读它。
    shellStateProvider: live,
    bridge,
    // 冒烟/测试注入用的两个口子：生产时都不给，走下面的真实现。
    // 注入的 launchHost 同样要把结果记进 ready——否则后面的 skylight:host / skylight:rpc /
    // skylight:subscribe 全因 ready === null 直接返回，真实 Electron 测试走不到生产订阅路径。
    resolveHost: launchHost === undefined ? (async () => {
      const paths = resolveLockPaths({ directory: resolveHostDirectory() });
      const found = await ensureHost({ pipe: paths.pipe, lockFile: paths.lockFile });
      if (found.ok === true) ready = found;
      return found;
    }) : (async () => {
      const found = await launchHost();
      if (found?.ok === true) ready = found;
      return found;
    }),
    spawnShell: spawnShell ?? (async () => {
      const window = new BrowserWindow({
        // 验收：默认窗口尺寸与 DSH 对齐（1280 × 820）；最小尺寸仍保留 1024 × 640。
        width: 1280,
        height: 820,
        minWidth: 1024,
        minHeight: 640,
        backgroundColor: SHELL_TOKENS['--sh-bg-0'],
        show: false,
        title: PRODUCT_NAME,
        // 验收修正：Windows 上不要那条白色系统标题栏。保留原生窗口按钮（overlay），
        // 配色由 titleBarOverlayFor 按当前主题给；其他平台维持原生的窗口框架。
        ...(process.platform === 'win32'
          ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlayFor('dark') }
          : {}),
        // Windows 任务栏 / Alt-Tab 的位图图标（由 icon.svg 栅格化，见 scripts/generate-icon.mjs）。
        icon: fileURLToPath(new URL('./icon.png', import.meta.url)),
        webPreferences: {
          preload: fileURLToPath(new URL('./preload.mjs', import.meta.url)),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
        },
      });
      // 窗口销毁后访问 `window.webContents` 本身会抛，先把引用留下来给关闭收尾用。
      const contents = window.webContents;
      windowOpen = true;
      window.setMenuBarVisibility?.(false);
      window.once('ready-to-show', () => window.show());
      window.on('closed', () => {
        windowOpen = false;
        // 真实 Electron 里 webContents 的 destroyed 也会来；但窗口关闭与 destroyed 的先后
        // 不保证，两条路径任一先到都要把订阅收干净（cleanupSender 幂等）。
        cleanupSender(contents);
      });
      // 验收（2026-12-15）：窗口 × = 退出应用并结束主机，不弹确认。
      // 先尽力让主机收工（最多等 3s，主机没应答也照关），再放行窗口关闭；
      // 应用退出时装机的 before-quit 仍负责把待落盘的设置刷下去。
      let allowed = false;
      window.on('close', (event) => {
        if (allowed) return;
        event.preventDefault();
        void (async () => {
          if (ready !== null) {
            try {
              await Promise.race([
                shell.bridge().connect({ url: ready.url, token: ready.token })
                  .rpc(HOST_SHUTDOWN_ACTION, {}, { client: 'shell' }),
                new Promise((resolve) => { setTimeout(resolve, 3000); }),
              ]);
            } catch (error) {
              warn(`[shell] 关窗时主机没能收工：${error?.message ?? error}`);
            }
          }
          allowed = true;
          window.close();
        })();
      });
      void window.loadFile(fileURLToPath(new URL('./window.html', import.meta.url)));
      return {
        window,
        show: () => window.show(),
        isAlive: () => window.isDestroyed?.() !== true,
        close: () => window.close(),
        // 窗口 × 需要进 P6 时，主进程序往这一头发（U29 的 `skylight:window`）。
        events: {
          send: (channel, payload) => {
            if (window.isDestroyed?.() === true) return false;
            let contents;
            try {
              contents = window.webContents;
            } catch {
              return false;
            }
            return sendToSender(contents, channel, payload);
          },
        },
      };
    }),
  });

  ipcMain.handle('skylight:host', () => (ready === null ? null : { url: ready.url, pid: ready.pid }));
  ipcMain.handle('skylight:events-query', () => shell.eventsQuery());
  /**
   * 渲染层唯一的主机入口：根令牌不出主进程，`/rpc` 在这里转发（`shell/preload.mjs` 只转发）。
   *
   * F2：preload 只送 `{requestId, deadlineMs?}`（通道原语，不进主机请求体）。主进程按请求号
   * 建 `AbortController` + 期限计时器，把操作号/绝对期限随请求头转发；取消通道只 abort 这把
   * controller。主机没回结果就断连时，这里回统一终态而不是抛一个 IPC 序列化错误。
   */
  ipcMain.handle(RPC_CHANNEL, async (event, action, params, options) => {
    // F5 加固：只接受主 frame。这里返回既有的 host/unauthorized，不新增错误码。
    if (rejectForeignFrame(event, 'skylight:rpc')) {
      return failure('host/unauthorized', 'RPC 只接受主窗口主 frame 的调用');
    }
    if (ready === null) return failure('host/not-running', '主机还没起来');
    const source = options !== null && typeof options === 'object' ? options : {};
    const requestId = typeof source.requestId === 'string' && source.requestId !== ''
      ? source.requestId
      : `rpc-${Date.now().toString(36)}-${++rpcSequence}`;
    // 同号请求已经在飞：不并发发第二条；主机那边也会以"进行中"回答同号重试。
    if (pendingRpcs.has(requestId)) {
      return failure(
        OPERATION_IN_PROGRESS_CODE,
        `rpc ${requestId} is already in flight`,
        { details: { operationId: requestId } },
      );
    }
    const requested = Number.isInteger(source.deadlineMs) && source.deadlineMs > 0
      ? Math.min(source.deadlineMs, TIMEOUTS.RPC_DEADLINE_MAX_MS)
      : rpcDeadlineMs;
    const deadlineAt = Date.now() + requested;
    const entry = {
      requestId,
      sender: event?.sender ?? null,
      controller: new AbortController(),
      deadlineTimer: null,
      abortReason: null,
    };
    pendingRpcs.set(requestId, entry);
    entry.deadlineTimer = setTimeout(() => abortPendingRpc(entry, 'deadline'), requested);
    entry.deadlineTimer.unref?.();
    // 页面销毁/重载：这条 RPC 的调用方已经不存在，按取消收尾（主机仍按类别决定收/停）。
    const onSenderGone = () => abortPendingRpc(entry, 'caller');
    try {
      entry.sender?.on?.('destroyed', onSenderGone);
      entry.sender?.on?.('did-start-navigation', onSenderGone);
    } catch {
      // 假 sender（测试）没有事件接口就退化成只靠取消通道/期限。
    }
    try {
      const request = rpcRequestFrom(source);
      return await shell.bridge().connect({ url: ready.url, token: ready.token })
        .rpc(
          request.action ?? action,
          request.params ?? params,
          {
            ...(request.client === undefined ? {} : { client: request.client }),
            signal: entry.controller.signal,
            operationId: requestId,
            deadlineAt,
          },
        );
    } catch (error) {
      if (entry.abortReason === 'deadline') {
        return deadlineExceededResult({ operationId: requestId, deadlineAt });
      }
      if (entry.abortReason === 'caller') {
        return cancelledResult({ operationId: requestId, reason: 'caller' });
      }
      throw error;
    } finally {
      if (entry.deadlineTimer !== null) clearTimeout(entry.deadlineTimer);
      pendingRpcs.delete(requestId);
      try {
        entry.sender?.removeListener?.('destroyed', onSenderGone);
        entry.sender?.removeListener?.('did-start-navigation', onSenderGone);
      } catch {
        // 摘监听失败不改变"这条 RPC 已收尾"。
      }
    }
  });
  /** F2 的取消通道：preload 在渲染层 AbortSignal 触发时发同一条请求号。 */
  ipcMain.on(RPC_CANCEL_CHANNEL, (event, message) => {
    const requestId = typeof message === 'string' ? message : message?.requestId;
    if (typeof requestId !== 'string' || requestId === '') return;
    const entry = pendingRpcs.get(requestId);
    if (entry === undefined) return;
    // 只许同一 sender 取消自己的请求。
    if (entry.sender !== null && event?.sender !== undefined && event.sender !== entry.sender) return;
    abortPendingRpc(entry, 'caller');
  });
  /**
   * 渲染层自己的窗口动作（U29）：**不是**关主机的路，也不携带任何主机动作名。
   * 关主机只有 `host.shutdown`（`/rpc`），这里只有最小化与真关窗。
   */
  ipcMain.on(WINDOW_COMMAND_CHANNEL, (_event, command) => {
    const liveWindow = shell.window();
    const target = liveWindow !== null && typeof liveWindow === 'object' ? liveWindow.window ?? liveWindow : null;
    if (target === null) return;
    const name = command !== null && typeof command === 'object' ? command.command : command;
    if (name === WINDOW_COMMANDS.MINIMIZE) target.minimize?.();
    else if (name === WINDOW_COMMANDS.CLOSE) target.close?.();
  });
  // 渲染层每次落主题（启动与手动切换）都会发一条；overlay 跟着顶栏换底色/符号色。
  ipcMain.on(TITLEBAR_THEME_CHANNEL, (_event, payload) => {
    const liveWindow = shell.window();
    const target = liveWindow !== null && typeof liveWindow === 'object' ? liveWindow.window ?? liveWindow : null;
    const theme = payload !== null && typeof payload === 'object' ? payload.theme : payload;
    applyTitleBarOverlay(target, theme === 'light' ? 'light' : 'dark');
  });
  /**
   * 只允许主 frame 发 RPC / 订阅 / ACK / 注销（审计 F5 的 senderFrame 加固）。
   *
   * 真实 Electron 44 的 `event.senderFrame` 是 WebFrameMain：主 frame 的 `parent` 为
   * null，iframe 的 `parent` 是对象。旧 Electron 或测试替身没有这个字段时放行——这不是
   * 新的必填协议，只是把「子 frame 也能调」这条不必要的面收掉。URL allowlist 未在本卡
   * 做：窗口加载的是本地 `window.html`，URL 形态在打包/开发/测试三种环境不同，误杀主
   * frame 的代价高于收益；主 frame 限制已经挡住跨 frame 调用。
   */
  const isMainFrameEvent = (event) => {
    const frame = event?.senderFrame;
    if (frame === null || frame === undefined) return true;
    try {
      const parent = frame.parent;
      return parent === null || parent === undefined;
    } catch {
      // frame 已销毁：拿不到身份就按不可信处理，别让一次读取把主进程弄崩。
      return false;
    }
  };
  const rejectForeignFrame = (event, where) => {
    if (isMainFrameEvent(event)) return false;
    warn(`[shell] ${where}: 拒绝非主 frame 的调用`);
    return true;
  };

  /** 主进程 → 渲染层的字节额度。ACK 回来之前，这一帧都算在途。 */
  const recordMaxOutstanding = (sub) => {
    if (sub.flow !== null && sub.flow.maxOutstandingBytes > subscriptionDiagnostics.maxOutstandingBytes) {
      subscriptionDiagnostics.maxOutstandingBytes = sub.flow.maxOutstandingBytes;
    }
  };
  const recordStreamGap = (sub, frame, bytes) => {
    sub.droppedFrames += 1;
    sub.droppedBytes += bytes;
    sub.droppedLines += frame.lines;
    subscriptionDiagnostics.streamDroppedFrames += 1;
    subscriptionDiagnostics.streamDroppedBytes += bytes;
    subscriptionDiagnostics.streamDroppedLines += frame.lines;
  };
  const enterStreamThrottle = (sub) => {
    if (sub.throttled) return;
    sub.throttled = true;
    sub.throttleEpisodes += 1;
    subscriptionDiagnostics.streamThrottleEpisodes += 1;
    warn(
      `[shell] ${sub.channel}: 渲染端确认额度用尽（在途 ${sub.flow?.outstandingBytes ?? 0} 字节），`
      + '暂停转发可丢的日志/终端帧；确认回落后重订阅取新快照恢复',
    );
  };
  /**
   * events 到限：断开这一条 IPC 订阅，而不是静默丢事件。
   *
   * 客户端（`client-src/lib/transport.js`）在 close 后用最后收到的 seq 作为 `since`
   * 重连；Host 的 `subscribe()` 对仍在环里的区间回放、对过期/越界的 since 只发
   * `sessions.reset`。两条路都能把视图重新对齐，所以这里丢掉的那一帧不需要单独通知。
   */
  const closeEventsForBackpressure = (sub) => {
    if (sub.released) return;
    subscriptionDiagnostics.eventsBackpressureCloses += 1;
    warn(
      `[shell] ${sub.channel}: 渲染端确认额度用尽（在途 ${sub.flow?.outstandingBytes ?? 0} 字节），`
      + '断开事件面；客户端按 since 重连，过期则由 Host 发 reset',
    );
    sendToSender(sub.sender, sub.channel, { close: true, code: 1013, reason: 'backpressure' });
    releaseSubscription(sub);
  };
  /**
   * 发一帧并记额度。`noteSent` 必须在 `send` 之前：测试里的同步 IPC 替身会在这个调用
   * 返回前就把 ACK 送回来，后记会让 ACK 扣不到刚发的那一帧；真实 Electron 是异步送达，
   * 两种时序都正确。send 失败时用 noteAck 回滚这一帧。
   */
  const deliverCredited = (sub, payload, bytes) => {
    sub.flow.noteSent(bytes);
    recordMaxOutstanding(sub);
    if (sendToSender(sub.sender, sub.channel, payload) !== true) {
      sub.flow.noteAck(bytes);
      releaseSubscription(sub);
      return false;
    }
    return true;
  };
  const deliverFrame = (sub, payload) => {
    if (sub.released === true) return;
    // 未声明 credit 的订阅（旧 driver/旧测试）保持原样直送：没有 ACK 通道就没有可信的
    // 在途量，硬套额度只会让它们在第一帧之后永久停摆。
    if (sub.flow === null) {
      if (sendToSender(sub.sender, sub.channel, payload) !== true) releaseSubscription(sub);
      return;
    }
    const bytes = payloadByteLength(payload);
    // 主进程自己构造的关闭信封是控制帧：不占数据额度。
    if (isCloseEnvelope(payload)) {
      sendToSender(sub.sender, sub.channel, payload);
      return;
    }
    if (sub.kind === 'events') {
      if (!sub.flow.canSend(bytes)) {
        closeEventsForBackpressure(sub);
        return;
      }
      if (!deliverCredited(sub, payload, bytes)) return;
      // 单帧就把在途推过上限（>高水位）时，下一帧不再等：立刻断开，让 since 重连接手。
      if (sub.flow.outstandingBytes > sub.flow.highWatermarkBytes) closeEventsForBackpressure(sub);
      return;
    }
    // stream（串口日志/SSH 终端）：只丢 data/二进制；控制帧与恢复快照永远尝试送达。
    if (sub.throttled === true) {
      const frame = classifyStreamPayload(payload);
      if (frame.droppable) {
        recordStreamGap(sub, frame, bytes);
        return;
      }
      deliverCredited(sub, payload, bytes);
      return;
    }
    if (!sub.flow.canSend(bytes)) {
      const frame = classifyStreamPayload(payload);
      if (frame.droppable) {
        enterStreamThrottle(sub);
        recordStreamGap(sub, frame, bytes);
        return;
      }
      // 控制帧：不因额度不足而丢，但发完仍要进入限流态，后续 data 不再挤进队列。
    }
    if (!deliverCredited(sub, payload, bytes)) return;
    if (sub.flow.outstandingBytes > sub.flow.highWatermarkBytes) enterStreamThrottle(sub);
  };
  /**
   * 把一条 carrier 挂到订阅上。返回 false 表示建立失败（已收尾并给渲染层一条 close）。
   *
   * 所有监听都先校验 `sub.socket === socket`：重订阅后旧 carrier 的迟到帧/迟到 close
   * 不能打到新订阅上。
   */
  const attachCarrier = (sub, open) => {
    let carrier = null;
    try {
      carrier = open();
    } catch (error) {
      warn(`[shell] ${sub.channel}: 订阅建立失败：${error?.message ?? error}`);
      releaseSubscription(sub);
      sendToSender(sub.sender, sub.channel, { close: true, code: 1011 });
      return false;
    }
    const socket = carrier !== null && typeof carrier === 'object' ? carrier.socket : null;
    if (socket === null || typeof socket !== 'object' || typeof socket.addEventListener !== 'function') {
      warn(`[shell] ${sub.channel}: 订阅没有可用的 socket`);
      releaseSubscription(sub);
      sendToSender(sub.sender, sub.channel, { close: true, code: 1011 });
      return false;
    }
    const onMessage = (frame) => {
      if (sub.released === true || sub.socket !== socket) return;
      deliverFrame(sub, frame?.data);
    };
    const onClose = (frame) => {
      if (sub.released === true || sub.socket !== socket) return;
      sendToSender(sub.sender, sub.channel, { close: true, code: frame?.code });
      releaseSubscription(sub);
    };
    sub.carrier = carrier;
    sub.socket = socket;
    sub.onMessage = onMessage;
    sub.onClose = onClose;
    sub.detach = () => {
      try {
        socket.removeEventListener?.('message', onMessage);
        socket.removeEventListener?.('close', onClose);
      } catch {
        // 摘监听失败不改变“这条 carrier 已废弃”。
      }
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    return true;
  };
  /**
   * 日志/终端恢复：关掉旧 carrier（不向渲染层发 close），重开同参数订阅。
   *
   * 新 carrier 的首帧是 Host 的 snapshot/screen（串口环形缓冲或 SSH 无头屏幕），
   * 渲染层模型把它当新的权威基线整段替换，因此主进程限流期间没转发的行只要仍在
   * Host 缓冲里就会被补回来；Host 自己报的 droppedLines 继续作为永久丢失的唯一账。
   */
  const resubscribeStream = (sub) => {
    if (sub.released === true || sub.throttled !== true) return;
    sub.throttled = false;
    sub.reopens += 1;
    subscriptionDiagnostics.streamResubscribes += 1;
    sub.detach?.();
    sub.detach = null;
    closeCarrier(sub.carrier);
    sub.carrier = null;
    sub.socket = null;
    attachCarrier(sub, sub.open);
  };
  /** `/events` 与两条数据面流：主进程连，帧按文本转给 preload（接缝只认 DOM 的字符串帧）。 */
  ipcMain.on(SUBSCRIBE_CHANNEL, (event, request) => {
    if (rejectForeignFrame(event, 'skylight:subscribe')) return;
    if (ready === null || request === null || typeof request !== 'object') return;
    const sender = event?.sender;
    if (sender === null || typeof sender !== 'object') return;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed() === true) return;
    const kind = request.kind === 'stream' ? 'stream' : 'events';
    const channel = kind === 'stream' ? streamChannelOf(request.sessionId) : EVENTS_CHANNEL;
    // 同一 sender + 同一通道只保留最新一条：页面重载后 preload 会重新订阅，旧连接必须
    // 在这里断掉，否则旧连接还会往重载后的页面推帧（重复/串台）。
    const existing = subscriptionsBySender.get(sender);
    if (existing !== undefined) {
      for (const sub of [...existing.entries]) {
        if (sub.channel === channel) releaseSubscription(sub);
      }
    }
    const subscribeId = typeof request.subscribeId === 'string'
      && request.subscribeId !== '' && request.subscribeId.length <= 128
      ? request.subscribeId
      : null;
    // 同一个 subscribeId 重复订阅（preload 重放/竞态）：先收掉旧的一条，保证按号关闭
    // 永远只指向最新 carrier。
    if (subscribeId !== null) {
      const duplicate = subscriptionsBySender.get(sender)?.byId.get(subscribeId);
      if (duplicate !== undefined) releaseSubscription(duplicate);
    }
    // F4 的 credit 只在 preload 明确声明时启用；旧 driver 没有 ACK 通道，仍按原行为直送。
    const credited = subscribeId !== null && request.credit === true;
    // 渲染层只带 `{client:'shell'}`；`shellPid/window` 是壳主进程的状态（§3.2），必须在这里
    // 合并进去——否则主机只看到一条普通连接，`host.status.host.shell.windowOpen` 永远是 false。
    const query = { ...shell.eventsQuery(), ...(request.query ?? {}) };
    const sub = {
      kind,
      sender,
      channel,
      subscribeId,
      credited,
      request,
      flow: credited ? new FrameCredit(kind === 'stream' ? streamLimits : eventsLimits) : null,
      carrier: null,
      socket: null,
      onMessage: null,
      onClose: null,
      detach: null,
      open: null,
      released: false,
      throttled: false,
      throttleEpisodes: 0,
      reopens: 0,
      droppedFrames: 0,
      droppedBytes: 0,
      droppedLines: 0,
    };
    // 重订阅用的是同一份请求参数；bound 每次现取，发现文件换了也能跟上。
    sub.open = () => {
      const bound = bridge.connect({ url: ready.url, token: ready.token });
      return kind === 'stream'
        ? bound.stream({ sessionId: request.sessionId, transport: request.transport, query: request.query })
        : bound.events({ since: request.since ?? EVENTS_SINCE, query });
    };
    const bucket = trackSender(sender);
    bucket.entries.add(sub);
    if (subscribeId !== null) bucket.byId.set(subscribeId, sub);
    attachCarrier(sub, sub.open);
  });
  /**
   * F5 的注销协议：preload 的 `close()` 发 `{subscribeId}`，这里只关那一条 carrier。
   * 不按通道名批量关——同一 sender 的其它流（另一个会话、events）必须原样活着。
   */
  ipcMain.on(UNSUBSCRIBE_CHANNEL, (event, message) => {
    if (rejectForeignFrame(event, 'skylight:unsubscribe')) return;
    const subscribeId = typeof message === 'string' ? message : message?.subscribeId;
    if (typeof subscribeId !== 'string' || subscribeId === '') return;
    const sub = subscriptionsBySender.get(event?.sender)?.byId.get(subscribeId);
    if (sub !== undefined) releaseSubscription(sub);
  });
  /** F4 的 ACK：按订阅号扣掉渲染端报告的字节；流回到低水位后重订阅取快照恢复。 */
  ipcMain.on(STREAM_ACK_CHANNEL, (event, message) => {
    if (rejectForeignFrame(event, 'skylight:stream-ack')) return;
    const subscribeId = typeof message === 'string' ? message : message?.subscribeId;
    if (typeof subscribeId !== 'string' || subscribeId === '') return;
    const sub = subscriptionsBySender.get(event?.sender)?.byId.get(subscribeId);
    if (sub === undefined || sub.released === true || sub.flow === null) return;
    sub.flow.noteAck(typeof message === 'object' ? message?.bytes : 0);
    if (sub.kind === 'stream' && sub.throttled === true && sub.flow.atLowWater()) resubscribeStream(sub);
  });

  // item 82：开发期热加载只在 `app.isPackaged === false` 且带 `--dev`（`npm run dev`）时挂
  // watcher；`npm start` 与打包版在这里拿到 `null`，连一个 fs.watch 都不建。它只重建
  // client.js 并刷新渲染层，主机进程（串口/SSH 会话）不动。
  // 必须排在 `await shell.launch()` 之前：首次启动拉起主机/扫描期间保存的修改也要触发构建；
  // 窗口还没就绪时刷新会安全跳过（产物已落盘，窗口起来后读到的就是新 client.js）。
  const devHotReload = startDevHotReload({
    argv,
    isPackaged: app.isPackaged,
    resolveWindow: () => shell.window(),
  });
  app.on?.('before-quit', () => devHotReload?.close());

  await shell.launch().then(async (launched) => {
    // U36 B3：主机没起来时窗口也要开——P12（启动失败）是唯一说得清原因的界面，
    // 它需要 `{code, message}`；没有窗口这条事实就永远到不了人眼前。
    if (launched !== null && typeof launched === 'object' && launched.ok === false) {
      await deliverHostFailure(shell, launched.error ?? null);
    }
  });
  /**
   * F4/F5 的自测观测面（内部诊断，不是公开协议）：当前订阅数、在途字节峰值、限流
   * 次数与丢弃账。UI/MCP/CLI 都不读它；测试与 `deliverables` 的自测记录读它。
   */
  const subscriptionStats = () => {
    let active = 0;
    let credited = 0;
    let throttled = 0;
    let outstandingBytes = 0;
    for (const bucket of subscriptionsBySender.values()) {
      for (const sub of bucket.entries) {
        active += 1;
        if (sub.flow === null) continue;
        credited += 1;
        outstandingBytes += sub.flow.outstandingBytes;
        if (sub.throttled === true) throttled += 1;
      }
    }
    return Object.freeze({
      active,
      credited,
      legacy: active - credited,
      throttled,
      outstandingBytes,
      ...subscriptionDiagnostics,
    });
  };
  return Object.freeze({ ...shell, electron: api, subscriptionStats });
}

/**
 * U36 B3：把启动失败信封送到渲染层（P12 的 `code · message` 唯一来源）。
 *
 * 仍守着 §4.3 的壳开关：`--shell=never` 是主机拉起的壳，绝不再开第二个窗口；只有
 * `--shell=auto`（人双击那个）才为失败开窗。窗口加载完成后才发（`did-finish-load`），
 * 早发会落在一个还没有 preload 的文档上。
 */
export async function deliverHostFailure(shell, error) {
  if (shell.shellMode !== 'auto') return null;
  const opened = await shell.windowShow();
  if (opened !== null && typeof opened === 'object' && opened.ok === false) return null;
  const live = shell.window();
  const target = live !== null && typeof live === 'object' && live.window !== undefined ? live.window : live;
  let webContents = null;
  try {
    webContents = target !== null && typeof target === 'object' ? target.webContents : null;
  } catch {
    // 窗口销毁后访问 `target.webContents` 本身就会抛 `Object has been destroyed`；
    // 拿不到 webContents 就没有 P12 可画，安全返回（与 spawnShell 的 events.send 同口径）。
    return null;
  }
  if (webContents === null || webContents === undefined || typeof webContents.send !== 'function') return null;
  const payload = Object.freeze({
    code: typeof error?.code === 'string' && error.code !== '' ? error.code : 'host/start-failed',
    message: typeof error?.message === 'string' ? error.message : String(error?.message ?? ''),
  });
  const send = () => {
    // 窗口在加载完成前被关掉：没有 P12 可画，也不该让主进程崩。
    sendToSender(webContents, HOST_FAILED_CHANNEL, payload);
  };
  if (typeof webContents.isLoading === 'function' && webContents.isLoading() === true) {
    webContents.once('did-finish-load', send);
  } else {
    send();
  }
  return payload;
}

/**
 * 启动点（U40）：Electron 主进程里求值到本模块 = `electron shell/main.mjs`（或打包后应用目录的
 * `main` 指到这里）。不能用 argv 比对：Electron 文件模式下 `process.argv[1]` 是
 * `electron/js2c/browser_init`，目录模式下是应用目录——两者都不等于本文件。
 *
 * 也**不能**顶层 `await createElectronShell(...)`：ESM 主入口求值没结束前 Electron 不发
 * `ready`，而 createElectronShell 内部 `await app.whenReady()`——两边互等，死锁。`.then`
 * 让模块求值立刻结束，ready 才发得出来。被测试/其它 Node 模块 import 时（没有 electron）
 * 这个分支不成立，保持零副作用。
 *
 * 真实 Electron 集成测试会在主进程里 import 本模块、自己注入 launchHost 调
 * `createElectronShell`；`SKYLIGHT_SHELL_NO_AUTOSTART=1` 让这次 import 不按生产入口自启，
 * 否则测试一加载就会去发现/拉起真主机。生产启动（含打包版）不设这个变量。
 */
if (process.env.SKYLIGHT_SHELL_NO_AUTOSTART !== '1'
  && process.versions.electron !== undefined && process.type === 'browser') {
  void createElectronShell({ argv: process.argv }).catch((error) => {
    console.error(`[shell] 启动失败：${error?.stack ?? error}`);
    process.exitCode = 1;
  });
}
