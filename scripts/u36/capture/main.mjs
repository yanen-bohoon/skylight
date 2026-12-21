import { app, BrowserWindow, ipcMain, session } from 'electron';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { ScriptedHost } from './scripted-host.mjs';
import { runSteps } from './steps.mjs';

/**
 * U36 截图驱动（Electron 主进程入口）。
 *
 * 用法（在仓库根目录）：
 *   electron scripts/u36/capture/main.mjs --out "deliverables/U-standalone-host-截图" [--only S01,S02]
 *
 * 每张截图都来自**真 Electron 窗口**：驱动页（`drive-boot.js`）把 `shell/window.html`
 * 原样装进同一份文档——React UMD、`shell/host.mjs`、`client.js` 全是真的，唯一的替换是
 * 主机那一侧按剧本回答（`scripted-host.mjs`）。驱动只做四件事：按 §10 的视口开窗、
 * 跑"点这个按钮 / 敲这个键"的步骤、等画面稳定 1 秒、`capturePage` 落 PNG。
 */

const ROOT = new URL('../../../', import.meta.url);
const at = (path) => fileURLToPath(new URL(path, ROOT));

const args = process.argv.slice(2);
const argOf = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};

const OUT = argOf('out', 'deliverables/U-standalone-host-截图');
const ONLY = (argOf('only', '') ?? '').split(',').map((item) => item.trim()).filter(Boolean);
const REPORT = argOf('report', '.u36-shots.json');
const LOG = argOf('log', '.u36-shots.log');
const STABLE_MS = Number.parseInt(argOf('stable', '1000'), 10) || 1000;
// 证据对比用：`--root` 指定要加载的页面根（例如基线 commit 的临时副本），不写死仓库根；
// `--scenarios` 换一组剧本。都不传时行为与此前完全一致。
const APP_ROOT_ARG = argOf('root', '');
const APP_ROOT = APP_ROOT_ARG === '' ? ROOT : pathToFileURL(`${resolve(APP_ROOT_ARG).replace(/[\\/]+$/, '')}/`);
const appAt = (path) => fileURLToPath(new URL(path, APP_ROOT));
const SCENARIOS_ARG = argOf('scenarios', '');
const { SCENARIOS } = SCENARIOS_ARG === ''
  ? await import('./scenarios.mjs')
  : await import(pathToFileURL(resolve(SCENARIOS_ARG)).href);

/** 文件名：`<编号>-<页面>-<状态>-<视口>.png`（§10）。 */
export function fileNameOf(scenario) {
  const state = scenario.state.replace(/（/g, '(').replace(/）/g, ')');
  return `${scenario.id}-${scenario.page}-${state}-${scenario.viewport}.png`;
}

const run = (window, code) => window.webContents.executeJavaScript(code, true);

/**
 * 主进程侧的日志：**只用同步写**。
 *
 * 在 Electron 主进程里 `process.stdout.write` 是一条异步 IPC，多次写进管道会自己把
 * 事件循环顶死（第一次跑完就再也不往下走）；同步写没有这个问题。
 */
const say = (line) => {
  try {
    appendFileSync(at(LOG), `${line}\n`);
  } catch {
    // 日志写不进去不影响截图本身。
  }
  // stdout 只留最后一次，见上。
};

/** 驱动页文件名：每张图一份（同一份文档连续导航会撞上缓存/在飞的加载）。 */
const drivePageOf = (viewport, index) => `drive-u36-${viewport.width}x${viewport.height}-${index}.html`;

/** 当前这一张图的主机（`skylight:rpc` 与订阅都打到它）。 */
let host = null;

/** 主进程侧的驱动页：与 `shell/main.mjs` 同一套 webPreferences，只换 preload。 */
function createWindow({ width, height }) {
  const window = new BrowserWindow({
    width,
    height,
    show: true,
    backgroundColor: '#0E1013',
    title: 'Skylight · U36 截图驱动',
    webPreferences: {
      preload: at('scripts/u36/capture/preload-u36.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  window.setMenuBarVisibility(false);
  window.setContentSize(width, height);
  // 渲染进程的报错要留在记录里：步骤只看得见 DOM，抛在事件处理器里的异常只能从这里看。
  window.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) say(`  [renderer:${level}] ${message}`);
  });
  return window;
}

/** 把 localStorage 里的种子写进**当前源**（file:// 同目录同源，换页不丢）。 */
async function seedStorage(window, pairs) {
  const script = `(() => {
    const pairs = ${JSON.stringify(pairs)};
    for (const [key, value] of pairs) localStorage.setItem(key, JSON.stringify(value));
    return pairs.map(([key]) => key);
  })()`;
  // 还没导航过时源是 about:blank（不能写 localStorage）：先落一个同目录的空白页。
  await ensureSeedOrigin(window);
  return run(window, script);
}

/** 确保当前文档是一个能写 localStorage 的 file:// 页面（同一目录、同一源）。 */
async function ensureSeedOrigin(window) {
  if (window.webContents.getURL() === '' || window.webContents.getURL().startsWith('about:')) {
    await window.loadFile(appAt('shell/drive-seed.html')).catch(async () => {
      await writeFile(appAt('shell/drive-seed.html'), '<!doctype html><meta charset="utf-8"><title>seed</title>');
      await window.loadFile(appAt('shell/drive-seed.html'));
    });
  }
}

/**
 * 每张图从干净的 localStorage 开始。
 *
 * 驱动一直用**同一个窗口**（Electron 最后窗口关掉就拆事件循环），file:// 同源下上一张的
 * 设备表 / 历史 / 树展开记忆会活到下一张：S47a 的「空」会被 S47b 的种子污染。种子是每张
 * 图自己的前置条件，所以先清空再种。
 */
async function clearStorage(window) {
  await ensureSeedOrigin(window);
  await run(window, '(() => { localStorage.clear(); return true; })()').catch(() => {});
}

/**
 * 在页面里跑一段代码；失败时把**渲染进程里的原因**带回来。
 *
 * `executeJavaScript` 只会回一句 "Script failed to execute"，真正的原因在渲染进程的
 * 控制台里——这里包一层 try/catch，把 `message` 与 `stack` 第一行交回主进程。
 */
async function tryRun(window, code) {
  try {
    return await run(window, code);
  } catch (error) {
    const detail = await run(window, `(() => {
      try { ${code} } catch (inner) { return String(inner && inner.stack ? inner.stack : inner).split('\\n').slice(0, 3).join(' | '); }
      return 'no-throw';
    })()`).catch((inner) => String(inner?.message ?? inner));
    return { ok: false, reason: String(error?.message ?? error), detail };
  }
}

/** 把驱动页装进窗口：先写一份带驱动脚本的临时页（与 `window.html` 同目录，相对路径不变），再 `loadFile`。 */
async function loadDrive(window, viewport, index) {
  const html = await readFile(appAt('shell/window.html'), 'utf8');
  const boot = await readFile(at('scripts/u36/capture/drive-boot.js'), 'utf8');
  const marker = '<script src="vendor/react.production.min.js"></script>';
  // 驱动页与原窗口页唯一的差别：boot 脚本插在 React **之前**（它要先把接缝挂好），
  // 其余字节逐字保留。boot 在 `DOMContentLoaded` 把 `</body>` 之后的部分写回来。
  //
  // 为什么不是"写整个 `<body>`"：`window.html` 的 `</body>` 之后才是那四个 `<script>`
  // （React / 宿主脚本 / client.js 故意排在文档末尾），写 body 会把它们再写一遍——页面里
  // 就有两份 React 与两份 client.js。所以剩余部分只含"真窗口页自己的结尾"。
  const page = html.replace(marker, `<script src="drive-boot.js"></script>\n  ${marker}`);
  const file = drivePageOf(viewport, index);
  await writeFile(appAt(`shell/${file}`), page);
  await writeFile(appAt('shell/drive-boot.js'), boot);
  await window.loadFile(appAt(`shell/${file}`), { query: { w: String(viewport.width), h: String(viewport.height) } });
  const ready = await run(window, `new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (window.__drive !== undefined && window.__drive.ready() === true) { resolve(true); return; }
      if (Date.now() - started > 20000) { resolve(false); return; }
      setTimeout(tick, 50);
    };
    tick();
  })`);
  if (ready !== true) throw new Error('drive page never became ready');
  // 首帧（sessions.reset / 端口表 / 会话列表）都是异步到的：等它们落地再开始点，
  // 否则第一下点击会落在还没有会话行的树上（`querySelector` 拿不到 → 步骤失败）。
  await run(window, `new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const tree = document.querySelector('#sh-tree-slot [data-sh-tree]');
      const panels = document.querySelector('#sh-content-slot .dsl-panel');
      const settled = tree !== null && panels !== null && Date.now() - started > 800;
      if (settled || Date.now() - started > 15000) { resolve(true); return; }
      setTimeout(tick, 50);
    };
    tick();
  })`);
}

/** 等画面稳定：`ms` 内没有 DOM 变更（骨架、shimmer、动画都会改 DOM）。 */
async function settle(window, ms = STABLE_MS) {
  return run(window, `new Promise((resolve) => {
    let last = Date.now();
    const observer = new MutationObserver(() => { last = Date.now(); });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    const started = Date.now();
    const tick = () => {
      if (Date.now() - last >= ${ms} || Date.now() - started > 20000) {
        observer.disconnect();
        resolve({ quietMs: Date.now() - last });
        return;
      }
      requestAnimationFrame(tick);
    };
    tick();
  })`);
}

/** 整窗截图：`capturePage()` 给的是窗口内容（含窗口边框内的全部像素）。 */
async function shoot(window, file) {
  const image = await window.capturePage();
  const size = image.getSize();
  await writeFile(file, image.toPNG());
  return { file, width: size.width, height: size.height };
}

/**
 * 真窗口的计算值探针（硬检查②、B7 居中、B11 尺寸）。
 *
 * 截图只能"看"，这里把判定要的数字直接量出来：圆角/外框取 `getComputedStyle`，居中取
 * 卡片中心与视口中心的偏移。场景里的 `measure` 是选择器数组，结果原样进报告。
 */
async function measure(window, selectors) {
  if (!Array.isArray(selectors) || selectors.length === 0) return null;
  return run(window, `(() => {
    const out = {};
    for (const selector of ${JSON.stringify(selectors)}) {
      const node = document.querySelector(selector);
      if (node === null) { out[selector] = null; continue; }
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      out[selector] = {
        borderRadius: style.borderRadius,
        borderWidth: style.borderTopWidth,
        borderStyle: style.borderTopStyle,
        inlineBorder: node.style?.border ?? null,
        inlineRadius: node.style?.borderRadius ?? null,
        position: style.position,
        parentChain: (() => {
          const chain = [];
          for (let node2 = node.parentElement; node2 !== null && chain.length < 6; node2 = node2.parentElement) {
            chain.push(node2.tagName.toLowerCase() + (node2.id === '' ? '' : '#' + node2.id) + (node2.className === '' ? '' : '.' + String(node2.className).split(/\\s+/).join('.')));
          }
          return chain;
        })(),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        centerDelta: {
          x: Math.round((rect.left + rect.right) / 2 - window.innerWidth / 2),
          y: Math.round((rect.top + rect.bottom) / 2 - window.innerHeight / 2),
        },
      };
    }
    return out;
  })()`);
}

function viewportOf(scenario) {
  const [width, height] = scenario.viewport.split('x').map((value) => Number.parseInt(value, 10));
  return { width, height };
}

async function captureScenario(scenario, window, index) {
  host = new ScriptedHost();
  await host.start({
    sessions: scenario.sessions ?? [],
    script: scenario.script ?? {},
    holdEvents: scenario.holdEvents === true,
    streams: scenario.streams ?? null,
  });
  // 真实 Host 的串口数据面每秒有 stats 心跳；剧本主机默认只发首帧，长步骤会把
  // 正常空闲误演成「数据流已中断 N 秒」。这里每 400ms 推一条无副作用的 ping，
  // 只让客户端刷新"链路还活着"的计时，不改任何状态、不触发重绘。
  const pinger = setInterval(() => {
    if (host === null || host.crashed === true) return;
    for (const row of scenario.sessions ?? []) {
      if (typeof row?.id === 'string') host.pingStream(row.id);
    }
  }, 400);
  pinger.unref?.();
  try {
    // 每张图自己的前置条件：先清掉上一张留下的 localStorage（设备表 / 历史 / 展开记忆）。
    await clearStorage(window);
    // 先种数据（localStorage）再导航：P8/P9/P13 的列表来源在浏览器存储里，种晚一帧
    // 就会先画出空表再跳一次。
    if (Array.isArray(scenario.seeds) && scenario.seeds.length > 0) {
      await seedStorage(window, scenario.seeds);
    }
    await loadDrive(window, viewportOf(scenario), index);
    // B3：主机启动失败的真实通道（主进程 → 渲染层 `skylight:host-failed`）。
    // 驱动页与生产 preload 同形地接这一条；窗口加载完成后才投递（与 shell/main.mjs 一致）。
    if (scenario.hostFailure !== null && typeof scenario.hostFailure === 'object') {
      window.webContents.send('skylight:host-failed', scenario.hostFailure);
    }
    // "运行中崩溃"：树/面板已经拿到首帧之后整台替身下线（连监听一起关），
    // 之后的重连退避、重试上限与崩溃判定全由壳自己跑。
    if (scenario.crashBeforeSteps === true) {
      await host.crash();
    }
    // 页面第一帧之后才发生的主机侧事件（P12 的 `host.state=error` 等），按剧本逐帧投递。
    for (const frame of scenario.eventsAfterLoad ?? []) {
      host.publish(frame.type, frame.data ?? {});
    }
    if (scenario.crashAfterEvents === true) {
      await host.crash();
    }
    const steps = await runSteps((code) => tryRun(window, code), scenario.steps ?? [], () => {}, async (step) => {
      // 证据用：记录当前 Host 调用快照（不产生新请求），用于证明展开/收起等阅读动作零请求。
      if (step.kind === 'hostCalls') {
        return { ok: true, calls: host.calls.map((entry) => entry.action), count: host.calls.length };
      }
      host.publish(step.event, step.data ?? {});
      return { ok: true };
    });
    if (steps.ok !== true) {
      const detail = steps.results.find((row) => row.ok === false) ?? {};
      // 步骤失败时把页面里实际存在的接缝标号收回来：选择器写错时，记录里能直接看到真名。
      const inventory = await tryRun(window, `(() => {
        const rows = [];
        for (const node of document.querySelectorAll('*')) {
          for (const attribute of node.attributes) {
            if (/^data-(sh|dsl)-/.test(attribute.name)) {
              rows.push(attribute.name + '=' + attribute.value);
            }
          }
        }
        return { ok: true, rows: [...new Set(rows)].slice(0, 600), errors: Array.isArray(window.__driveErrors) ? window.__driveErrors.slice(-6) : [] };
      })()`).catch(() => null);
      return { ok: false, reason: `step failed: ${steps.step.kind} ${steps.step.selector ?? ''} ${detail.detail ?? detail.reason ?? ''}`, steps, inventory, calls: host.calls.map((entry) => entry.action) };
    }
    // "主机那一侧没了"：整台替身下线（连监听一起关），之后的重连与崩溃判定照常跑。
    if (scenario.dropEvents === true) {
      await host.crash();
    }
    await settle(window);
    const measures = await measure(window, scenario.measure).catch(() => null);
    return { ok: true, steps, calls: host.calls.map((entry) => entry.action), measures };
  } finally {
    clearInterval(pinger);
    const finished = host;
    host = null;
    await finished.stop();
  }
}

async function main() {
  await mkdir(at(OUT), { recursive: true });
  // 同一个 user-data-dir 跨多次运行会缓存 `../client.js`：代码改了但页面还跑旧脚本，
  // 截图看起来"没变化"（U36 收尾踩过）。缓存不是被测事实，开拍前清掉。
  await session.defaultSession.clearCache().catch(() => {});
  const wanted = SCENARIOS.filter((scenario) => ONLY.length === 0 || ONLY.includes(scenario.id));
  say(`wanted ${wanted.length}: ${wanted.map((row) => row.id).join(',')}`);
  const records = [];
  // 全程只用**一个**窗口：Electron 在最后一个窗口 `destroy()` 之后就把事件循环拆了
  // （`setTimeout` 不再派发），逐张开关窗的写法会在第一张之后永远停住。换视口用
  // `setContentSize`，换主机用重新导航（preload 每次导航都会重跑，拿到的就是这一张的主机）。
  let window = null;
  for (const scenario of wanted) {
    say(`· ${scenario.id} start`);
    const viewport = viewportOf(scenario);
    try {
      if (window === null || window.isDestroyed() === true) {
        window = createWindow(viewport);
      } else {
        window.setContentSize(viewport.width, viewport.height);
      }
      const result = await captureScenario(scenario, window, records.length);
      if (result.ok !== true) {
        records.push({ id: scenario.id, ok: false, reason: result.reason, steps: result.steps, inventory: result.inventory, calls: result.calls });
        say(`✗ ${scenario.id} ${result.reason}`);
        continue;
      }
      const shot = await shoot(window, join(at(OUT), fileNameOf(scenario)));
      records.push({ id: scenario.id, ok: true, ...shot, viewport: scenario.viewport, page: scenario.page, state: scenario.state, needs: scenario.needs, steps: result.steps, calls: result.calls, measures: result.measures });
      say(`✓ ${scenario.id} → ${fileNameOf(scenario)} (${shot.width}×${shot.height})`);
    } catch (error) {
      records.push({ id: scenario.id, ok: false, reason: String(error?.message ?? error) });
      say(`✗ ${scenario.id} ${error?.message ?? error}`);
    }
  }
  await writeFile(at(REPORT), JSON.stringify(records, null, 2));
  say(`${records.filter((row) => row.ok).length}/${records.length} captured → ${at(OUT)}`);
  app.exit(0);
}

// 生产 preload kernel（`shell/preload-kernel.mjs`）的唯一 IPC 面：驱动页跑的是同一份
// `window.skylight`，主进程只在另一端回答同一组 `skylight:*`（U36 K1）。
ipcMain.handle('skylight:rpc', async (_event, action, params) => {
  if (host === null || host.crashed === true) return { ok: false, error: { code: 'host/not-running', message: '主机已停止' } };
  return host.rpc(action, params ?? {});
});

ipcMain.on('skylight:subscribe', (event, request) => {
  if (host === null || request === null || typeof request !== 'object') return;
  // 渲染层用生产通道名（`skylight:*`）；剧本主机内部仍用 `u36:*` 记账
  // （`ScriptedHost.subscribe` 的首帧 reset、`publish`/`crash` 的分组都按这个前缀）。
  const stream = request.kind === 'stream';
  const channel = stream ? `skylight:stream:${request.sessionId ?? ''}` : 'skylight:events';
  const hostChannel = stream ? `u36:stream:${request.sessionId ?? ''}` : 'u36:events';
  // 崩溃之后的重连必须**失败**（ECONNREFUSED 的等价物）：给一条 close，客户端的退避与
  // 重试上限才照常跑到 `crashed`。
  if (host.crashed === true) {
    event.sender.send(channel, { close: true, code: 1006 });
    return;
  }
  host.subscribe(hostChannel, (message) => {
    if (event.sender.isDestroyed() !== true) event.sender.send(channel, message);
  });
});

// ESM 入口里顶层 `await app.whenReady()` 会等死（ready 要等模块求值结束才派发），
// 所以这里显式挂回调：`ready` 一到就跑，模块求值当场结束。
app.whenReady().then(main, (error) => {
  process.stderr.write(`u36 capture: app never became ready: ${error?.message ?? error}\n`);
  app.exit(1);
});
