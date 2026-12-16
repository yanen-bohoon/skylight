// 评审探针：用开发自测的同一套 fixture（真实 React 19 + 真实 client.js）复核
// scrollWidth 判据、抖动、泄漏、降级、首帧、359/360 冲突。不属于交付物。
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
const only = new Set(argOf('--only', 'semantics,coverage,osc,leak,degrade,firstframe,critical').split(','));
const outFile = argOf('--out', path.join(here, 'probe-out.json'));

const port = 9444 + Math.floor(Math.random() * 100);
const profileDir = fs.mkdtempSync(path.join(process.env.TEMP, 'probe-edge-'));
const child = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--allow-file-access-from-files',
  'about:blank',
], { stdio: 'ignore' });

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
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error('devtools did not start');
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.id === undefined) return;
      const entry = this.pending.get(message.id);
      if (entry === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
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
      expression, awaitPromise: true, returnByValue: true,
    });
    if (result.exceptionDetails !== undefined) {
      throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
    }
    return result.result.value;
  }

  close() { this.ws.close(); }
}

const HELPERS = `<script>
window.__probe = {
  rows() { return [...document.querySelectorAll('[data-dsl-pane-actions]')]; },
  state() {
    return window.__probe.rows().map(row => {
      const rect = row.getBoundingClientRect();
      const style = getComputedStyle(row);
      const padR = parseFloat(style.paddingRight);
      const padL = parseFloat(style.paddingLeft);
      const clipRight = rect.right - padR;
      const icons = [...row.querySelectorAll('.dsl-icon-btn')].map(button => {
        const box = button.getBoundingClientRect();
        return {
          action: button.getAttribute('data-dsl-action'),
          left: Math.round(box.left * 1000) / 1000,
          right: Math.round(box.right * 1000) / 1000,
        };
      });
      return {
        mark: row.hasAttribute('data-dsl-pane-actions-wrap'),
        flexWrap: style.flexWrap,
        overflowX: style.overflowX,
        clientWidth: row.clientWidth,
        scrollWidth: row.scrollWidth,
        width: Math.round(rect.width * 1000) / 1000,
        height: Math.round(rect.height * 1000) / 1000,
        padL, padR,
        clipRight: Math.round(clipRight * 1000) / 1000,
        clipped: icons.filter(icon => icon.right > clipRight + 0.5).length,
        icons,
        children: [...row.children].map(child => {
          const box = child.getBoundingClientRect();
          return {
            cls: (typeof child.className === 'string' ? child.className : child.tagName).slice(0, 40),
            left: Math.round(box.left * 1000) / 1000,
            right: Math.round(box.right * 1000) / 1000,
            width: Math.round(box.width * 1000) / 1000,
          };
        }),
      };
    });
  },
  flips: 0,
  watch() {
    window.__probe.flips = 0;
    for (const row of window.__probe.rows()) {
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.attributeName === 'data-dsl-pane-actions-wrap') window.__probe.flips += 1;
        }
      });
      observer.observe(row, { attributes: true, attributeFilter: ['data-dsl-pane-actions-wrap'] });
    }
    return window.__probe.rows().length;
  },
  needNowrap() {
    return window.__probe.rows().map(row => {
      const had = row.hasAttribute('data-dsl-pane-actions-wrap');
      row.removeAttribute('data-dsl-pane-actions-wrap');
      const sw = row.scrollWidth;
      const cw = row.clientWidth;
      if (had) row.setAttribute('data-dsl-pane-actions-wrap', 'true');
      return { sw, cw };
    });
  },
};
</script>`;

const RO_STATS = `<script>
(() => {
  const Native = window.ResizeObserver;
  window.__ro = { created: 0, observed: 0, disconnected: 0, callbacks: 0, live: [], native: typeof Native };
  if (typeof Native !== 'function') return;
  window.ResizeObserver = class {
    constructor(callback) {
      this.id = window.__ro.created++;
      this.targets = [];
      window.__ro.live.push(this);
      this.inner = new Native((entries, observer) => {
        window.__ro.callbacks += 1;
        callback(entries, observer);
      });
    }
    observe(target) {
      window.__ro.observed += 1;
      this.targets.push(target);
      return this.inner.observe(target);
    }
    unobserve(target) { return this.inner.unobserve(target); }
    disconnect() {
      window.__ro.disconnected += 1;
      window.__ro.live = window.__ro.live.filter(item => item !== this);
      return this.inner.disconnect();
    }
  };
})();
</script>`;

const NO_RO = `<script>delete window.ResizeObserver; window.__noRO = typeof window.ResizeObserver;</script>`;

const FRAMES = `<script>
window.__frames = [];
(function tick() {
  const row = document.querySelector('[data-dsl-pane-actions]');
  if (row !== null) {
    const rect = row.getBoundingClientRect();
    const style = getComputedStyle(row);
    const clipRight = rect.right - parseFloat(style.paddingRight);
    const icons = [...row.querySelectorAll('.dsl-icon-btn')];
    window.__frames.push({
      t: Math.round(performance.now()),
      mark: row.hasAttribute('data-dsl-pane-actions-wrap'),
      wrap: style.flexWrap,
      h: Math.round(rect.height * 100) / 100,
      clipped: icons.filter(button => button.getBoundingClientRect().right > clipRight + 0.5).length,
    });
  }
  requestAnimationFrame(tick);
})();
</script>`;

async function main() {
  const page = await waitForDevtools();
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  const fixtureDir = path.join(here, 'fixture');
  const fixtureHtml = fs.readFileSync(path.join(fixtureDir, 'index.html'), 'utf8');
  // 每场景一个新文档（Page.navigate）而不是 setDocumentContent：后者复用同一个 window/realm，
  // 模块表与 React 根会串场，实测会偶发「app.js 跑了但面板没渲染」的空量测。
  const BOOT = `<script type="module">
const query = location.search || '';
const element = document.createElement('script');
element.type = 'module';
element.src = './app.js' + query;
document.head.appendChild(element);
</script>`;
  const runners = {
    plain: '',
    rostats: RO_STATS,
    noro: NO_RO,
    frames: FRAMES,
  };
  const runnerOf = (prelude) => {
    if (prelude === RO_STATS) return 'rostats';
    if (prelude === NO_RO) return 'noro';
    if (prelude === FRAMES) return 'frames';
    return 'plain';
  };
  // 宽度写进文档里（#slot 定宽）而不是靠 Emulation 覆盖：实测 setDeviceMetricsOverride 在
  // 导航后要晚一拍才落到新文档，会把「宽度 × 量集」的对应关系整体错一位。
  const runnerFiles = new Map();
  const ensureRunner = (name, width) => {
    const key = `${name}-${width}`;
    if (runnerFiles.has(key)) return runnerFiles.get(key);
    const html = fixtureHtml
      .replace('</style>', `  #slot { flex: none; width: ${width}px; }\n</style>`)
      .replace('<script type="module" src="./app.js"></script>',
        `${HELPERS}\n${runners[name]}\n${BOOT}`);
    const file = path.join(fixtureDir, `runner-${key}.html`);
    fs.writeFileSync(file, html);
    runnerFiles.set(key, file);
    return file;
  };
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1040, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `file:///${ensureRunner('plain', 1800).replace(/\\/g, '/')}` });
  await sleep(300);

  const results = {};

  async function load(options = {}) {
    const {
      width = 400, height = 1040, locale = 'zh', layout = 'single', state = 'shown', prelude = '',
    } = options;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1800, height, deviceScaleFactor: 1, mobile: false,
    });
    const file = ensureRunner(runnerOf(prelude), width);
    const url = `file:///${file.replace(/\\/g, '/')}`
      + `?scene=session&state=${state}&w=${width}&locale=${locale}&layout=${layout}`;
    await cdp.send('Page.navigate', { url });
    const collapsed = state === 'hidden';
    const predicate = `(() => {
      const rows = window.__probe ? window.__probe.rows() : [];
      const area = document.querySelector('.dsl-split-area');
      const app = document.querySelector('.dsl-app');
      return {
        up: Boolean(window.__logModel) && rows.length >= 1,
        rows: rows.length,
        sessions: window.__logModel ? window.__logModel.getSnapshot().sessions.length : -1,
        layout: area === null ? null : area.getAttribute('data-layout'),
        collapsed: document.querySelector('.dsl-sidebar-collapsed') !== null,
        width: app === null ? -1 : Math.round(app.getBoundingClientRect().width * 1000) / 1000,
        slot: Math.round((document.getElementById('slot') ?? { getBoundingClientRect: () => ({ width: -1 }) }).getBoundingClientRect().width),
        rect: rows.map(row => {
          const box = row.getBoundingClientRect();
          return [Math.round(box.left * 100) / 100, Math.round(box.width * 100) / 100,
            Math.round(box.height * 100) / 100].join('|');
        }).join(','),
        errors: (window.__errors ?? []).slice(0, 2),
      };
    })()`;
    let previous = null;
    let same = 0;
    let lastError = null;
    for (let attempt = 0; attempt < 140; attempt += 1) {
      let now;
      try {
        now = await cdp.evaluate(predicate);
      } catch (error) {
        // 导航过程中执行上下文会被销毁，重试即可。
        lastError = String(error.message ?? error).slice(0, 120);
        await sleep(100);
        continue;
      }
      const ready = now.up && now.layout === layout && now.collapsed === collapsed
        && now.slot === width;
      if (ready && previous !== null && now.rect === previous.rect && now.rect !== '') same += 1;
      else if (ready) same = 1;
      else same = 0;
      previous = now;
      if (same >= 3) return;
      await sleep(100);
    }
    throw new Error(`not ready: ${JSON.stringify(options)} ${JSON.stringify(previous)} ${lastError ?? ''}`);
  }

  if (only.has('semantics')) {
    const record = {};
    await load({ width: 419, locale: 'en', prelude: '' });
    record.wrapped = (await cdp.evaluate('window.__probe.state()'))[0];
    record.nowrapNeed = await cdp.evaluate(`(() => {
      const row = window.__probe.rows()[0];
      const had = row.hasAttribute('data-dsl-pane-actions-wrap');
      row.removeAttribute('data-dsl-pane-actions-wrap');
      const style = getComputedStyle(row);
      const box = row.getBoundingClientRect();
      const kids = [...row.children].map(child => child.getBoundingClientRect().width);
      const gap = parseFloat(style.columnGap);
      const sw = row.scrollWidth;
      const cw = row.clientWidth;
      const maxRight = Math.max(...[...row.querySelectorAll('*')].map(el => el.getBoundingClientRect().right));
      const out = {
        sw, cw,
        rowRight: Math.round(box.right * 1000) / 1000,
        maxDescendantRight: Math.round(maxRight * 1000) / 1000,
        padL: parseFloat(style.paddingLeft), padR: parseFloat(style.paddingRight),
        kids: kids.map(value => Math.round(value * 1000) / 1000),
        gap,
        sumKidsGapPad: Math.round((kids.reduce((a, b) => a + b, 0) + gap * (kids.length - 1)
          + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)) * 1000) / 1000,
        overflowX: style.overflowX,
      };
      if (had) row.setAttribute('data-dsl-pane-actions-wrap', 'true');
      return out;
    })()`);
    record.synthetic = await cdp.evaluate(`(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:100px;padding:0 10px;overflow:hidden;height:20px';
      const inner = document.createElement('div');
      inner.style.cssText = 'width:200px;height:10px';
      probe.appendChild(inner);
      document.body.appendChild(probe);
      const out = {
        sw: probe.scrollWidth, cw: probe.clientWidth,
        padL: parseFloat(getComputedStyle(probe).paddingLeft),
        padR: parseFloat(getComputedStyle(probe).paddingRight),
        contentBox: probe.clientWidth - parseFloat(getComputedStyle(probe).paddingLeft) - parseFloat(getComputedStyle(probe).paddingRight),
      };
      probe.remove();
      return out;
    })()`);
    record.atExactNeed = await cdp.evaluate(`(() => {
      const row = window.__probe.rows()[0];
      row.removeAttribute('data-dsl-pane-actions-wrap');
      const need = row.scrollWidth;
      row.setAttribute('data-dsl-pane-actions-wrap', 'true');
      const slot = document.getElementById('slot');
      const rowClient = row.clientWidth;
      const slotWidth = slot.getBoundingClientRect().width;
      slot.style.width = (slotWidth + (need - rowClient)) + 'px';
      return { need, rowClient, slotWidth };
    })()`);
    await sleep(400);
    record.afterShrinkToNeed = { state: (await cdp.evaluate('window.__probe.state()'))[0] };
    results.semantics = record;
    console.log('semantics done');
  }

  if (only.has('coverage')) {
    const widths = [300, 320, 340, 359, 360, 379, 380, 390, 400, 410, 419, 420, 560, 677, 720, 721];
    const rows = [];
    for (const locale of ['zh', 'en']) {
      for (const width of widths) {
        await load({ width, locale, state: 'shown' });
        const state = (await cdp.evaluate('window.__probe.state()'))[0];
        rows.push({ layout: 'single', locale, state: 'shown', width, ...state });
      }
    }
    for (const locale of ['zh', 'en']) {
      for (const width of [700, 720, 780, 820, 860, 900, 940, 1024]) {
        await load({ width, locale, layout: 'split-v', state: 'hidden' });
        const state = await cdp.evaluate('window.__probe.state()');
        rows.push({ layout: 'split-v', locale, state: 'hidden', width, rows: state });
      }
    }
    results.coverage = rows;
    console.log('coverage done', rows.length);
  }

  if (only.has('osc')) {
    const record = {};
    await load({ width: 420, locale: 'en', prelude: '' });
    record.base = (await cdp.evaluate('window.__probe.state()'))[0];
    record.critical = await cdp.evaluate(`(() => {
      const row = window.__probe.rows()[0];
      row.removeAttribute('data-dsl-pane-actions-wrap');
      const need = row.scrollWidth;
      row.setAttribute('data-dsl-pane-actions-wrap', 'true');
      const slot = document.getElementById('slot');
      const slotWidth = slot.getBoundingClientRect().width;
      const delta = need - row.clientWidth;
      slot.style.width = Math.round((slotWidth + delta) * 1000) / 1000 + 'px';
      return { need, oldRowClient: row.clientWidth, newSlot: slot.getBoundingClientRect().width };
    })()`);
    await sleep(300);
    record.atCritical = { state: (await cdp.evaluate('window.__probe.state()'))[0] };
    await cdp.evaluate('window.__probe.watch()');
    const sweep = [];
    for (const offset of [-1.2, -0.6, -0.4, 0, 0.4, 0.6, 1.2, 0.6, 0.4, 0, -0.4, -0.6, -1.2]) {
      const width = Math.round((record.critical.newSlot + offset) * 1000) / 1000;
      await cdp.evaluate(`document.getElementById('slot').style.width = '${width}px'`);
      await sleep(180);
      sweep.push({
        offset,
        flips: await cdp.evaluate('window.__probe.flips'),
        row: (await cdp.evaluate('window.__probe.state()'))[0],
      });
    }
    record.sweep = sweep;
    await cdp.evaluate('window.__probe.watch()');
    await sleep(1000);
    record.idleFlips = await cdp.evaluate('window.__probe.flips');
    await cdp.evaluate("document.getElementById('slot').style.width = ''");
    await cdp.evaluate('window.__probe.watch()');
    record.viewportSweep = [];
    for (const width of [420, 419, 420, 419, 420]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 1040, deviceScaleFactor: 1, mobile: false });
      await sleep(220);
      record.viewportSweep.push({
        width,
        flips: await cdp.evaluate('window.__probe.flips'),
        row: (await cdp.evaluate('window.__probe.state()'))[0],
      });
    }
    results.osc = record;
    console.log('osc done');
  }

  if (only.has('leak')) {
    const record = { cycles: [] };
    await load({ width: 400, locale: 'en', prelude: RO_STATS });
    record.nativeAvailable = await cdp.evaluate('window.__ro.native');
    record.mounted = {
      rows: await cdp.evaluate('window.__probe.rows().length'),
      roCreated: await cdp.evaluate('window.__ro.created'),
      observed: await cdp.evaluate('window.__ro.observed'),
      disconnected: await cdp.evaluate('window.__ro.disconnected'),
    };
    record.closeResult = await cdp.evaluate(`(async () => {
      window.__orphan = window.__probe.rows()[0];
      const result = await window.__logModel.closeSession('s1');
      return { ok: result === null ? null : result.ok, sessions: window.__logModel.getSnapshot().sessions.length };
    })()`);
    await sleep(400);
    record.afterClose = {
      rows: await cdp.evaluate('window.__probe.rows().length'),
      roCreated: await cdp.evaluate('window.__ro.created'),
      observed: await cdp.evaluate('window.__ro.observed'),
      disconnected: await cdp.evaluate('window.__ro.disconnected'),
      liveObservers: await cdp.evaluate('window.__ro.live.length'),
      callbacks: await cdp.evaluate('window.__ro.callbacks'),
    };
    record.orphanProbe = await cdp.evaluate(`(() => {
      const orphan = window.__orphan;
      const holder = document.createElement('div');
      holder.id = 'orphan-holder';
      holder.style.cssText = 'position:absolute;left:0;top:0;width:300px';
      holder.appendChild(orphan);
      document.body.appendChild(holder);
      return {
        before: window.__ro.callbacks,
        heldByObserver: window.__ro.live.some(observer => observer.targets.includes(orphan)),
        holderWidth: holder.getBoundingClientRect().width,
      };
    })()`);
    await sleep(50);
    await cdp.evaluate("document.getElementById('orphan-holder').style.width = '200px'");
    await sleep(400);
    record.orphanProbe.afterCallbacks = await cdp.evaluate('window.__ro.callbacks');
    record.orphanProbe.markAfterResize = await cdp.evaluate("window.__orphan ? String(window.__orphan.hasAttribute('data-dsl-pane-actions-wrap')) : 'gone'");
    record.refresh = await cdp.evaluate(`(async () => {
      await window.__logModel.refreshSessions();
      return window.__logModel.getSnapshot().sessions.length;
    })()`);
    await sleep(500);
    record.remounted = {
      rows: await cdp.evaluate('window.__probe.rows().length'),
      roCreated: await cdp.evaluate('window.__ro.created'),
      disconnected: await cdp.evaluate('window.__ro.disconnected'),
      liveObservers: await cdp.evaluate('window.__ro.live.length'),
    };
    if ((await cdp.evaluate('window.__probe.rows().length')) === 1) {
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await cdp.evaluate("window.__logModel.closeSession('s1')");
        await sleep(300);
        await cdp.evaluate('window.__logModel.refreshSessions()');
        await sleep(400);
        record.cycles.push({
          cycle,
          rows: await cdp.evaluate('window.__probe.rows().length'),
          roCreated: await cdp.evaluate('window.__ro.created'),
          disconnected: await cdp.evaluate('window.__ro.disconnected'),
          liveObservers: await cdp.evaluate('window.__ro.live.length'),
        });
      }
    }
    results.leak = record;
    console.log('leak done');
  }

  if (only.has('degrade')) {
    const record = {};
    await load({ width: 420, locale: 'en', prelude: NO_RO });
    record.noRO = await cdp.evaluate('window.__noRO');
    record.mountedAt420 = (await cdp.evaluate('window.__probe.state()'))[0];
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 1040, deviceScaleFactor: 1, mobile: false });
    await cdp.evaluate('window.dispatchEvent(new Event("resize"))');
    await sleep(600);
    record.resizedTo380NoRender = (await cdp.evaluate('window.__probe.state()'))[0];
    await sleep(600);
    record.resizedTo380Still = (await cdp.evaluate('window.__probe.state()'))[0];
    await cdp.evaluate("window.__logModel.toggleAutoScroll('s1')");
    await sleep(500);
    record.afterForcedRender = (await cdp.evaluate('window.__probe.state()'))[0];
    await load({ width: 380, locale: 'en', prelude: NO_RO });
    record.mountedAt380 = (await cdp.evaluate('window.__probe.state()'))[0];
    results.degrade = record;
    console.log('degrade done');
  }

  if (only.has('firstframe')) {
    const record = {};
    await load({ width: 380, locale: 'en', prelude: FRAMES });
    await sleep(500);
    record.en380 = await cdp.evaluate(`(() => {
      const frames = window.__frames;
      return {
        total: frames.length,
        first: frames.slice(0, 6),
        clippedFrames: frames.filter(frame => frame.clipped > 0).length,
        unwrappedFrames: frames.filter(frame => frame.mark === false).length,
      };
    })()`);
    await load({ width: 379, locale: 'zh', prelude: FRAMES });
    await sleep(500);
    record.zh379 = await cdp.evaluate(`(() => {
      const frames = window.__frames;
      return {
        total: frames.length,
        first: frames.slice(0, 4),
        clippedFrames: frames.filter(frame => frame.clipped > 0).length,
      };
    })()`);
    await load({ width: 380, locale: 'zh', prelude: FRAMES });
    await sleep(500);
    record.zh380 = await cdp.evaluate(`(() => {
      const frames = window.__frames;
      return {
        total: frames.length,
        first: frames.slice(0, 4),
        clippedFrames: frames.filter(frame => frame.clipped > 0).length,
      };
    })()`);
    results.firstframe = record;
    console.log('firstframe done');
  }

  if (only.has('critical')) {
    const record = {};
    for (const [width, locale] of [[379, 'zh'], [380, 'zh'], [379, 'en'], [380, 'en']]) {
      await load({ width, locale, prelude: '' });
      await cdp.evaluate('window.__probe.watch()');
      const before = await cdp.evaluate('window.__probe.state()');
      await sleep(1200);
      record[`${locale}${width}`] = {
        rows: before,
        flipsOver1200ms: await cdp.evaluate('window.__probe.flips'),
        need: await cdp.evaluate('window.__probe.needNowrap()'),
      };
    }
    results.critical = record;
    console.log('critical done');
  }

  // 宿主拖侧栏 / pane 变宽但 React 不渲染：有 ResizeObserver 时（drag）与没有时（degrade2）分别看
  if (only.has('drag')) {
    const record = {};
    await load({ width: 420, locale: 'en', prelude: '' });
    record.mounted = (await cdp.evaluate('window.__probe.state()'))[0];
    await cdp.evaluate("document.getElementById('slot').style.width = '380px'");
    await sleep(500);
    record.shrunkNoRender = (await cdp.evaluate('window.__probe.state()'))[0];
    await cdp.evaluate("document.getElementById('slot').style.width = '420px'");
    await sleep(500);
    record.grownBack = (await cdp.evaluate('window.__probe.state()'))[0];
    results.drag = record;
    console.log('drag done');
  }

  if (only.has('degrade2')) {
    const record = {};
    await load({ width: 420, locale: 'en', prelude: NO_RO });
    record.noRO = await cdp.evaluate('typeof window.ResizeObserver');
    record.mounted = (await cdp.evaluate('window.__probe.state()'))[0];
    await cdp.evaluate("document.getElementById('slot').style.width = '380px'");
    await sleep(800);
    record.shrunkNoRender = (await cdp.evaluate('window.__probe.state()'))[0];
    await cdp.evaluate("window.__logModel.toggleAutoScroll('s1')");
    await sleep(600);
    record.afterForcedRender = (await cdp.evaluate('window.__probe.state()'))[0];
    results.degrade2 = record;
    console.log('degrade2 done');
  }

  if (only.has('leak2')) {
    const record = { cycles: [] };
    await load({ width: 400, locale: 'en', prelude: RO_STATS });
    const stat = async () => ({
      created: await cdp.evaluate('window.__ro.created'),
      observed: await cdp.evaluate('window.__ro.observed'),
      disconnected: await cdp.evaluate('window.__ro.disconnected'),
      live: await cdp.evaluate('window.__ro.live.length'),
      rows: await cdp.evaluate('window.__probe.rows().length'),
    });
    record.initial = await stat();
    for (let cycle = 0; cycle < 4; cycle += 1) {
      await cdp.evaluate("window.__logModel.closeSession('s1')");
      await sleep(350);
      const afterClose = await stat();
      await cdp.evaluate('window.__logModel.refreshSessions()');
      await sleep(450);
      record.cycles.push({ cycle, afterClose, afterRemount: await stat() });
    }
    results.leak2 = record;
    record.errors = await cdp.evaluate('(window.__errors ?? []).slice(0, 5)');
    record.errorCount = await cdp.evaluate('(window.__errors ?? []).length');
    console.log('leak2 done');
  }

  // S6 口径自检：把 measure.mjs 的「越界」判定原样搬进页面，再塞三个合成元素，
  // 看「可见元素越出右边界」是否仍被抓、「不可见子树」是否只进留档、左越界是否按设计不再计。
  if (only.has('s6check')) {
    await load({ width: 400, locale: 'en', prelude: '' });
    results.s6check = await cdp.evaluate(`(() => {
      const app = document.querySelector('.dsl-app');
      const add = (css, cls) => {
        const element = document.createElement('div');
        element.className = cls;
        element.style.cssText = css;
        app.appendChild(element);
        return element;
      };
      const viewport = window.innerWidth;
      add('position:absolute;left:' + (viewport - 10) + 'px;top:40px;width:100px;height:10px', 'probe-visible-right');
      add('position:absolute;left:' + (viewport - 10) + 'px;top:60px;width:100px;height:10px;visibility:hidden', 'probe-invisible-right');
      add('position:absolute;left:-60px;top:80px;width:100px;height:10px', 'probe-visible-left');
      const outside = [];
      const invisible = [];
      for (const element of document.querySelectorAll('.dsl-app *')) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const style = getComputedStyle(element);
        if (style.visibility !== 'visible') {
          if (rect.right > window.innerWidth + 0.5 || rect.left < 0) invisible.push(element.tagName.toLowerCase());
          continue;
        }
        if (rect.right <= window.innerWidth + 0.5) continue;
        outside.push({ tag: element.tagName.toLowerCase(), cls: String(element.className).slice(0, 40), right: Math.round(rect.right) });
      }
      for (const element of document.querySelectorAll('[class^="probe-"]')) element.remove();
      return { viewport, outsideCount: outside.length, outside, invisibleCount: invisible.length };
    })()`);
    console.log('s6check done');
  }

  // 快速连续卸载：关会话与重拉背靠背（60ms 间隔），看 cleanup 会不会漏断/二次断开报错。
  if (only.has('rapid')) {
    await load({ width: 400, locale: 'en', prelude: RO_STATS });
    results.rapid = await cdp.evaluate(`(async () => {
      const steps = [];
      for (let index = 0; index < 8; index += 1) {
        await window.__logModel.closeSession('s1');
        await window.__logModel.refreshSessions();
        await new Promise(resolve => setTimeout(resolve, 60));
        steps.push({
          created: window.__ro.created,
          disconnected: window.__ro.disconnected,
          live: window.__ro.live.length,
          rows: window.__probe.rows().length,
          balanced: window.__ro.created - window.__ro.disconnected === window.__ro.live.length,
        });
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      return {
        steps,
        final: {
          created: window.__ro.created,
          disconnected: window.__ro.disconnected,
          live: window.__ro.live.length,
          rows: window.__probe.rows().length,
        },
        errors: (window.__errors ?? []).slice(0, 5),
        errorCount: (window.__errors ?? []).length,
      };
    })()`);
    console.log('rapid done');
  }

  if (only.has('extra')) {
    const record = {};
    // 1) 「恒为 3 的越界」到底是什么元素、是否可见、是否与动作栏无关
    await load({ width: 721, locale: 'en', state: 'hidden', prelude: '' });
    record.outsideEn721 = await cdp.evaluate(`(() => {
      const outside = [];
      for (const element of document.querySelectorAll('.dsl-app *')) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (rect.right <= window.innerWidth && rect.left >= 0) continue;
        const chain = [];
        let node = element.parentElement;
        for (let step = 0; step < 4 && node !== null; step += 1) {
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          chain.push({
            cls: ((typeof node.className === 'string' ? node.className : node.tagName) || node.tagName).slice(0, 40),
            overflowX: style.overflowX,
            left: Math.round(box.left * 1000) / 1000,
            width: Math.round(box.width * 1000) / 1000,
            display: style.display,
            visibility: style.visibility,
          });
          node = node.parentElement;
        }
        const box = element.getBoundingClientRect();
        const inActionRow = element.closest('[data-dsl-pane-actions]') !== null;
        const center = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        outside.push({
          tag: element.tagName.toLowerCase(),
          cls: (typeof element.className === 'string' ? element.className : element.tagName).slice(0, 40),
          left: Math.round(box.left * 1000) / 1000,
          right: Math.round(box.right * 1000) / 1000,
          inActionRow,
          hitTest: center === null ? null : center.tagName.toLowerCase() + '.' + String(center.className).split(' ')[0],
          chain,
        });
      }
      const rail = document.querySelector('.dsl-rail');
      const railStyle = rail === null ? null : getComputedStyle(rail);
      return {
        count: outside.length,
        outside,
        rail: railStyle === null ? null : {
          width: Math.round(rail.getBoundingClientRect().width * 1000) / 1000,
          display: railStyle.display,
          overflowX: railStyle.overflowX,
        },
        viewport: window.innerWidth,
      };
    })()`);
    await load({ width: 721, locale: 'zh', state: 'hidden', prelude: '' });
    record.outsideZh721 = await cdp.evaluate(`(() => {
      let count = 0;
      for (const element of document.querySelectorAll('.dsl-app *')) {
        const rect = element.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (rect.right <= window.innerWidth && rect.left >= 0) continue;
        count += 1;
      }
      return count;
    })()`);
    // 2) 每次渲染是否各读一次 scrollWidth（强制布局的口径）
    await load({ width: 400, locale: 'en', prelude: '' });
    record.scrollWidthReads = await cdp.evaluate(`(() => {
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth');
      window.__swReads = 0;
      Object.defineProperty(Element.prototype, 'scrollWidth', {
        configurable: true,
        get() {
          window.__swReads += 1;
          return descriptor.get.call(this);
        },
      });
      const reads = [];
      reads.push({ phase: 'idle-start', count: window.__swReads });
      return new Promise(resolve => {
        setTimeout(() => {
          const idle = window.__swReads;
          for (let index = 0; index < 10; index += 1) window.__logModel.toggleAutoScroll('s1');
          setTimeout(() => {
            resolve({
              idleReadsIn1000ms: idle,
              readsAfter10Toggles: window.__swReads - idle,
            });
          }, 600);
        }, 1000);
      });
    })()`);
    // 3) 一次「摘标记 + 读 scrollWidth + 挂标记」的强制布局代价（换行态最坏情况）
    await load({ width: 380, locale: 'en', prelude: '' });
    record.measureCost = await cdp.evaluate(`(() => {
      const row = window.__probe.rows()[0];
      const attribute = 'data-dsl-pane-actions-wrap';
      const run = (count) => {
        const start = performance.now();
        for (let index = 0; index < count; index += 1) {
          row.removeAttribute(attribute);
          void row.scrollWidth;
          row.setAttribute(attribute, 'true');
        }
        return (performance.now() - start) / count;
      };
      run(20);
      return {
        msPerMeasure: Math.round(run(200) * 1000) / 1000,
        endsWrapped: row.hasAttribute(attribute),
        heightStable: Math.round(row.getBoundingClientRect().height),
      };
    })()`);
    results.extra = record;
    console.log('extra done');
  }

  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  console.log(`wrote ${outFile}`);
  cdp.close();
  child.kill();
  await sleep(300);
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
