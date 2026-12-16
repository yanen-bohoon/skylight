// 320px 越界量测：本机 Edge（headless）+ CDP，按「宽度 × 侧边栏两态 × 场景」截图并量几何。
//
// 用法：node _selftest/measure.mjs [--out _selftest/out] [--tag after]
// 产物：<out>/<tag>-<scene>-<state>-<width>.png 与 <out>/<tag>-measure.json
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const here = import.meta.dirname;
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const outDir = path.resolve(here, argOf('--out', 'out'));
const tag = argOf('--tag', 'after');
const widths = argOf('--widths', '320,360,560,677,720,721,1024,1440').split(',').map(Number);
const height = Number(argOf('--height', '1040'));
const scenes = argOf('--scenes', 'session,empty').split(',');
fs.mkdirSync(outDir, { recursive: true });

const port = 9333 + Math.floor(Math.random() * 200);
const userDir = path.join(outDir, `.edge-${port}`);
const profileDir = fs.mkdtempSync(path.join(process.env.TEMP, 'dsl-edge-'));

const child = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--allow-file-access-from-files',
  '--hide-scrollbars=false',
  'about:blank',
], {
  // 沙箱下 Node 无法给子进程开管道（spawn EPERM），这里全部丢弃输出，只走 CDP 通信。
  stdio: 'ignore',
});

const stderr = '';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function httpJson(url) {
  const response = await fetch(url);
  return response.json();
}

async function waitForDevtools() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const targets = await httpJson(`http://127.0.0.1:${port}/json/list`);
      const page = targets.find(target => target.type === 'page');
      if (page !== undefined) return page;
    } catch {
      // 端口还没起来
    }
    await sleep(150);
  }
  throw new Error(`devtools did not start:\n${stderr.slice(-2000)}`);
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (entry === undefined) return;
        this.pending.delete(message.id);
        if (message.error !== undefined) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
        return;
      }
      this.events.push(message);
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
    }
    return result.result.value;
  }

  close() {
    this.ws.close();
  }
}

const MEASURE_JS = `(() => {
  const round = value => Math.round(value * 1000) / 1000;
  const box = element => {
    if (element === null) return null;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      top: round(rect.top), bottom: round(rect.bottom), left: round(rect.left), right: round(rect.right),
      width: round(rect.width), height: round(rect.height),
      scrollWidth: element.scrollWidth, clientWidth: element.clientWidth,
      display: style.display, minHeight: style.minHeight,
    };
  };
  const one = selector => box(document.querySelector(selector));
  const paneActions = document.querySelector('[data-dsl-pane-actions]');
  const icons = [];
  const texts = [];
  let previousRight = null;
  let overlapping = 0;
  const controls = paneActions === null
    ? []
    : [...paneActions.querySelectorAll('button, input, .dsl-filter-summary, .dsl-autoscroll-toggle')];
  const labelOf = element => (element.getAttribute('aria-label') ?? element.textContent ?? element.className ?? '')
    .trim().slice(0, 24);
  for (const element of controls) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (element.classList.contains('dsl-icon-btn')) {
      icons.push({
        label: labelOf(element),
        action: element.getAttribute('data-dsl-action'),
        top: round(rect.top),
        left: round(rect.left), right: round(rect.right), width: round(rect.width),
      });
    } else {
      texts.push({
        label: labelOf(element),
        cls: element.className,
        top: round(rect.top),
        left: round(rect.left), right: round(rect.right), width: round(rect.width),
        hidden: getComputedStyle(element).display === 'none',
      });
    }
  }
  // 工具栏自身 overflow:hidden 的裁剪线：内容区右边界。按钮右边界超过它就是被裁掉
  // 一截（越出视口只是其中一种表现，还有一种是被这一排自己裁掉、仍在窗口内）。
  const rowStyle = paneActions === null ? null : getComputedStyle(paneActions);
  const clipRight = paneActions === null ? 0
    : paneActions.getBoundingClientRect().right - parseFloat(rowStyle.paddingRight);
  const clippedIcons = icons.filter(icon => icon.right > clipRight + 0.5).length;
  const outside = [];
  for (const element of document.querySelectorAll('.dsl-app *')) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (rect.right <= window.innerWidth && rect.left >= 0) continue;
    outside.push({
      cls: (typeof element.className === 'string' ? element.className : element.tagName).slice(0, 60),
      tag: element.tagName.toLowerCase(),
      left: round(rect.left), right: round(rect.right), width: round(rect.width),
    });
  }
  // 同一行内两两重叠检查（工具栏会换行，不同行的控件按左边比较会误判）。
  const rows = new Map();
  for (const item of [...icons, ...texts.filter(entry => !entry.hidden)]) {
    const key = Math.round(item.top);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(item);
  }
  for (const row of rows.values()) {
    row.sort((a, b) => a.left - b.left);
    for (let i = 1; i < row.length; i += 1) {
      if (row[i].left < row[i - 1].right - 0.5) overlapping += 1;
      previousRight = row[i].right;
    }
  }
  const doc = document.scrollingElement;
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    app: one('.dsl-app'),
    workspace: one('.dsl-workspace'),
    rail: one('.dsl-rail'),
    card: one('.dsl-terminal-card'),
    empty: one('.dsl-terminal-empty'),
    pane: one('.dsl-pane'),
    paneActions: one('[data-dsl-pane-actions]'),
    appClass: (document.querySelector('.dsl-app')?.className ?? '').slice(0, 120),
    modelRailCollapsed: window.__logModel === undefined
      ? 'n/a'
      : window.__logModel.getSnapshot().railCollapsed,
    composer: one('.dsl-term-composer'),
    logArea: one('.dsl-log'),
    icons,
    controls: texts,
    paneActionsOutsideCount: outside.length,
    paneActionsOutside: outside.slice(0, 12),
    // 被工具栏自己的 overflow:hidden 裁掉一截的图标按钮数（含仍落在窗口内的情形）。
    clippedIcons,
    // 与项目已有口径（deliverables/evidence/measure-after-v2.json）同名的两个字段，
    // 让两次量测可以逐字段对照。
    outsideRight: outside.slice(0, 12),
    outsideRightCount: outside.length,
    overlappingControls: overlapping,
    horizontalOverflow: doc.scrollWidth > doc.clientWidth,
    scrollWidth: doc.scrollWidth,
    clientWidth: doc.clientWidth,
    errors: window.__errors === undefined ? [] : window.__errors,
  };
})()`;

// 量一遍「点击可用性」：图标按钮中心点上的元素必须是自己。
const CLICKABLE_JS = `(() => {
  const pane = document.querySelector('[data-dsl-pane-actions]');
  if (pane === null) return [];
  return [...pane.querySelectorAll('.dsl-icon-btn')].map(button => {
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      action: button.getAttribute('data-dsl-action'),
      x, y,
      inViewport: x >= 0 && x <= window.innerWidth && y >= 0 && y <= window.innerHeight,
      hitIsSelf: hit !== null && (hit === button || button.contains(hit)),
      hit: hit === null ? null : hit.tagName.toLowerCase() + (typeof hit.className === 'string' ? '.' + hit.className.split(' ')[0] : ''),
    };
  });
})()`;

async function main() {
  const page = await waitForDevtools();
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  // 面板自己的 prefers-reduced-motion 块会把过渡压到 .001ms。收起侧边栏时 grid 列宽有
  // .18s 过渡，不关就会量到动画中间态（721px 下 24 vs 24.9 两种左边界）。
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });

  // file:// 下不跟着 URL 查询串走 SPA 外层页面：每轮用 Page.setDocumentContent 直接写入 fixture HTML。
  const fixtureDir = path.join(here, 'fixture');
  const fixtureHtml = fs.readFileSync(path.join(fixtureDir, 'index.html'), 'utf8');
  await cdp.send('Page.navigate', { url: `file:///${fixtureDir.replace(/\\/g, '/')}/index.html` });
  await sleep(300);

  const results = {};
  for (const scene of scenes) {
    for (const state of ['shown', 'hidden']) {
      for (const width of widths) {
        cdp.events.length = 0;
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 1, mobile: false,
        });
        const withParams = fixtureHtml.replace(
          '<script type="module" src="./app.js"></script>',
          `<script type="module" src="./app.js?scene=${scene}&state=${state}&w=${width}"></script>`,
        );
        await cdp.send('Page.setDocumentContent', {
          frameId: page.id,
          html: withParams,
        });
        await sleep(120);
        // client.js 在加载后由我们自己挂错误收集，所以注入在导航后立即执行一次。
        for (let attempt = 0; attempt < 120; attempt += 1) {
          const ready = await cdp.evaluate('window.__ready === true');
          if (ready) break;
          await sleep(50);
        }
        // 固化滚动条行为：headless Edge 的 overlay 滚动条宽度与真机一致，这里直接量。
        await sleep(80);
        const measured = await cdp.evaluate(MEASURE_JS);
        const clickable = width <= 360 ? await cdp.evaluate(CLICKABLE_JS) : [];
        const consoleErrors = cdp.events
          .filter(event => event.method === 'Runtime.consoleAPICalled' && event.params.type === 'error')
          .map(event => event.params.args.map(arg => arg.value ?? arg.description ?? '').join(' '));
        const pageErrors = cdp.events
          .filter(event => event.method === 'Runtime.exceptionThrown')
          .map(event => event.params.exceptionDetails.exception?.description
            ?? event.params.exceptionDetails.text);
        measured.consoleErrors = consoleErrors;
        measured.pageErrors = pageErrors;
        measured.clickable = clickable;
        const key = `${scene}-${state}-${width}`;
        results[key] = measured;

        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(outDir, `${tag}-${key}.png`), Buffer.from(shot.data, 'base64'));
        const iconSummary = measured.icons
          .map(icon => `${icon.action || icon.label}:${icon.left}..${icon.right}`)
          .join(' | ');
        console.log([
          key.padEnd(24),
          `icons=${measured.icons.length}`,
          `outside=${measured.paneActionsOutsideCount}`,
          `overflow=${measured.horizontalOverflow}`,
          `overlap=${measured.overlappingControls}`,
          `errors=${pageErrors.length + consoleErrors.length}`,
          `card=${measured.card === null ? '-' : `${measured.card.top}..${measured.card.bottom}`}`,
          iconSummary,
        ].join(' '));
      }
    }
  }

  fs.writeFileSync(path.join(outDir, `${tag}-measure.json`), JSON.stringify(results, null, 2));
  cdp.close();
  child.kill();
  await sleep(300);
  console.log(`\nwrote ${path.join(outDir, `${tag}-measure.json`)}`);
}

main()
  .catch(error => {
    console.error(error);
    child.kill();
    process.exitCode = 1;
  })
  .finally(() => {
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
  });
