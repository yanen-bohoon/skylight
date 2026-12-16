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
// 本轮新增：英文语言包与分栏布局两个量集（上一轮只有 zh + single）。
const locales = argOf('--locales', 'zh').split(',');
const layouts = argOf('--layouts', 'single').split(',');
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
  // 分栏布局下两（多）个 pane 各有一条动作栏：逐条量，取并集/最坏值，单栏时与上一轮口径完全一致
  // （rowCount=1 时下面每个字段都退化成「那一条」）。
  const paneRows = [...document.querySelectorAll('[data-dsl-pane-actions]')];
  const icons = [];
  const texts = [];
  let overlapping = 0;
  let clippedIcons = 0;
  const rowsDetail = [];
  const labelOf = element => (element.getAttribute('aria-label') ?? element.textContent ?? element.className ?? '')
    .trim().slice(0, 24);
  // 直接子项的 min-content 宽：这一排「压到极限」需要的宽就是它的和。诊断用，不改 DOM
  // （克隆进 width:min-content 的盒子量完立刻移除）。
  const minContentOf = element => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:min-content;visibility:hidden';
    probe.appendChild(element.cloneNode(true));
    document.body.appendChild(probe);
    const value = probe.getBoundingClientRect().width;
    probe.remove();
    return round(value);
  };
  paneRows.forEach((paneActions, rowIndex) => {
    const rowStyle = getComputedStyle(paneActions);
    const rowRect = paneActions.getBoundingClientRect();
    const rowIcons = [];
    const controls = [...paneActions.querySelectorAll('button, input, .dsl-filter-summary, .dsl-autoscroll-toggle')];
    for (const element of controls) {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      const entry = {
        pane: rowIndex,
        label: labelOf(element),
        cls: element.className,
        top: round(rect.top),
        left: round(rect.left), right: round(rect.right), width: round(rect.width),
        hidden: getComputedStyle(element).display === 'none',
      };
      if (element.classList.contains('dsl-icon-btn')) {
        rowIcons.push({ ...entry, action: element.getAttribute('data-dsl-action') });
        icons.push(rowIcons[rowIcons.length - 1]);
      } else {
        texts.push(entry);
      }
    }
    // 工具栏自身 overflow:hidden 的裁剪线：内容区右边界。按钮右边界超过它就是被裁掉
    // 一截（越出视口只是其中一种表现，还有一种是被这一排自己裁掉、仍在窗口内）。
    const clipRight = rowRect.right - parseFloat(rowStyle.paddingRight);
    const rowClipped = rowIcons.filter(icon => icon.right > clipRight + 0.5).length;
    clippedIcons += rowClipped;
    rowsDetail.push({
      pane: rowIndex,
      left: round(rowRect.left), right: round(rowRect.right), width: round(rowRect.width),
      height: round(rowRect.height),
      scrollWidth: paneActions.scrollWidth, clientWidth: paneActions.clientWidth,
      flexWrap: rowStyle.flexWrap,
      clipRight: round(clipRight),
      clippedIcons: rowClipped,
      icons: rowIcons,
      children: [...paneActions.children].map(child => {
        const rect = child.getBoundingClientRect();
        const style = getComputedStyle(child);
        return {
          cls: (typeof child.className === 'string' ? child.className : child.tagName).slice(0, 40),
          left: round(rect.left), right: round(rect.right), width: round(rect.width),
          top: round(rect.top),
          minContent: minContentOf(child),
          flex: style.flex, minWidth: style.minWidth,
          text: (child.textContent ?? '').trim().slice(0, 20),
        };
      }),
    });
  });
  const paneActionsRow = rowsDetail.length === 0 ? null : rowsDetail[0];
  // 越界口径（评审 S6 修正）：只算「右边界超出视口右边界」。上一版把 rect.left < 0 也算进来，
  // 但折叠态 rail 的会话卡片只有 2px 宽、整条祖先链 visibility:hidden，卡片里的 14px 图标会得到
  // left=-7.469（元素不可见、elementFromPoint 也命不中），在 15 个 en 隐藏态 key 上恒为 3 条假阳性。
  // 这里同时跳过不可见子树：visibility 是继承属性，元素自己算出来不是 visible 就整棵子树不算。
  const outside = [];
  const invisible = [];
  const chainOf = (element, depth) => {
    const parts = [];
    let node = element.parentElement;
    for (let step = 0; step < depth && node !== null; step += 1) {
      const style = getComputedStyle(node);
      parts.push(((typeof node.className === 'string' ? node.className : node.tagName) || node.tagName).slice(0, 24)
        + (style.overflowX === 'visible' ? '' : '[ox:' + style.overflowX + ']'));
      node = node.parentElement;
    }
    return parts.join('<');
  };
  for (const element of document.querySelectorAll('.dsl-app *')) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const entry = {
      cls: (typeof element.className === 'string' ? element.className : element.tagName).slice(0, 60),
      tag: element.tagName.toLowerCase(),
      left: round(rect.left), right: round(rect.right), width: round(rect.width),
      chain: chainOf(element, 3),
    };
    const style = getComputedStyle(element);
    if (style.visibility !== 'visible') {
      // 只留档：不可见子树里被祖先裁到视口外的元素，不算越界，但要能证明它为什么不算。
      if (rect.right > window.innerWidth + 0.5 || rect.left < 0) invisible.push(entry);
      continue;
    }
    if (rect.right <= window.innerWidth + 0.5) continue;
    outside.push(entry);
  }
  // 同一行内两两重叠检查（工具栏会换行，不同行的控件按左边比较会误判；分栏时左右两条要分开）。
  const rows = new Map();
  for (const item of [...icons, ...texts.filter(entry => !entry.hidden)]) {
    const key = item.pane + '|' + Math.round(item.top);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(item);
  }
  for (const row of rows.values()) {
    row.sort((a, b) => a.left - b.left);
    for (let i = 1; i < row.length; i += 1) {
      if (row[i].left < row[i - 1].right - 0.5) overlapping += 1;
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
    paneActions: paneActionsRow,
    paneRowCount: rowsDetail.length,
    paneRows: rowsDetail,
    layout: document.querySelector('.dsl-split-area')?.getAttribute('data-layout') ?? null,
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
    // 让两次量测可以逐字段对照。越界只算右边界（见上面口径注释）。
    outsideRight: outside.slice(0, 12),
    outsideRightCount: outside.length,
    // 只留档、不计数：不可见子树里被祖先裁到视口外的元素（上一轮 15 个 en 隐藏态 key 的「恒为 3」）。
    invisibleRightCount: invisible.length,
    invisibleRight: invisible.slice(0, 3),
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
  for (const layout of layouts) {
  for (const locale of locales) {
    for (const scene of scenes) {
      for (const state of ['shown', 'hidden']) {
        for (const width of widths) {
          cdp.events.length = 0;
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width, height, deviceScaleFactor: 1, mobile: false,
          });
          const withParams = fixtureHtml.replace(
            '<script type="module" src="./app.js"></script>',
            `<script type="module" src="./app.js?scene=${scene}&state=${state}&w=${width}&locale=${locale}&layout=${layout}"></script>`,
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
          const key = `${layout}-${locale}-${scene}-${state}-${width}`;
          results[key] = measured;

          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(outDir, `${tag}-${key}.png`), Buffer.from(shot.data, 'base64'));
          const iconSummary = measured.paneRows
            .map((row, index) => `p${index}[${row.flexWrap},h=${row.height},clip=${row.clippedIcons}]`
              + row.icons.map(icon => `${icon.action}:${icon.left}..${icon.right}`).join('|'))
            .join(' ');
          console.log([
            key.padEnd(34),
            `icons=${measured.icons.length}`,
            `outside=${measured.paneActionsOutsideCount}`, `invisible=${measured.invisibleRightCount}`,
            `overflow=${measured.horizontalOverflow}`,
            `overlap=${measured.overlappingControls}`,
            `errors=${pageErrors.length + consoleErrors.length}`,
            `pane=${measured.pane === null ? '-' : `${measured.pane.left}..${measured.pane.right}`}`,
            iconSummary,
          ].join(' '));
        }
      }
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
