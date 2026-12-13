// U36 收尾：壳内 xterm 资产（同源 vendor）——资产落地、基址接缝、CSP 与插件路径不回归。
//
// 壳是 file:// 页面，没有 DSH 宿主的 `/serialLog/vendor/*` HTTP 路由。这里守三件事：
//   1. 四个 vendored 文件真的在仓库里、与安装的 npm 包逐字节一致、ESM 真能 import；
//   2. 四个路径只差一个基址：插件默认仍是 `/serialLog/vendor/*`，壳侧用注入的
//      `window.ioWorkbench.assets.vendorBase` 解析成同源绝对 URL（两种解析器都能用）；
//   3. CSP 只为同源样式放宽 `style-src 'self'`，脚本仍 'self'、连接仍 'none'。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { XTERM_ASSET_ROUTES } from '../host/xterm-assets.js';
import {
  XTERM_FIT_MODULE_PATH,
  XTERM_MODULE_PATH,
  XTERM_SEARCH_MODULE_PATH,
  XTERM_STYLESHEET_PATH,
  XTERM_VENDOR_BASE,
  xtermAssetPath,
  xtermVendorBase,
} from '../client-src/lib/ssh-terminal-viewport-constants.js';

const ROOT = new URL('..', import.meta.url);
const read = (file) => readFileSync(new URL(file, ROOT), 'utf8');
const require = createRequire(import.meta.url);

const VENDORED = Object.freeze(['xterm.mjs', 'xterm.css', 'addon-fit.mjs', 'addon-search.mjs']);

/** 在没有 window/document 的 Node 里跑一段断言，跑完恢复全局。 */
function withoutDom(run) {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  delete globalThis.window;
  delete globalThis.document;
  try {
    return run();
  } finally {
    if (savedWindow === undefined) delete globalThis.window;
    else Object.defineProperty(globalThis, 'window', savedWindow);
    if (savedDocument === undefined) delete globalThis.document;
    else Object.defineProperty(globalThis, 'document', savedDocument);
  }
}

function withShellSeam(vendorBase, baseUri, run) {
  return withoutDom(() => {
    globalThis.window = { ioWorkbench: { assets: { vendorBase } } };
    globalThis.document = { baseURI: baseUri };
    return run();
  });
}

test('xterm 资产：插件路径仍是 Host 的 /serialLog/vendor/*（未注入时）', () => {
  withoutDom(() => {
    assert.equal(XTERM_VENDOR_BASE, '/serialLog/vendor');
    assert.equal(xtermVendorBase(), '/serialLog/vendor');
    assert.equal(xtermAssetPath('xterm.mjs'), '/serialLog/vendor/xterm.mjs');
    assert.equal(XTERM_MODULE_PATH, '/serialLog/vendor/xterm.mjs');
    assert.equal(XTERM_FIT_MODULE_PATH, '/serialLog/vendor/addon-fit.mjs');
    assert.equal(XTERM_SEARCH_MODULE_PATH, '/serialLog/vendor/addon-search.mjs');
    assert.equal(XTERM_STYLESHEET_PATH, '/serialLog/vendor/xterm.css');
  });
});

test('xterm 资产：壳侧把注入基址解析成同源绝对 URL（import 与 link 共用）', () => {
  withShellSeam('./vendor/xterm', 'file:///C:/app/shell/window.html', () => {
    assert.equal(xtermVendorBase(), 'file:///C:/app/shell/vendor/xterm');
    assert.equal(xtermAssetPath('xterm.mjs'), 'file:///C:/app/shell/vendor/xterm/xterm.mjs');
    assert.equal(xtermAssetPath('xterm.css'), 'file:///C:/app/shell/vendor/xterm/xterm.css');
    assert.equal(xtermAssetPath('/addon-fit.mjs'), 'file:///C:/app/shell/vendor/xterm/addon-fit.mjs');
  });
  // 尾部斜杠不该产生 `//`；驱动页也在 shell/ 下，同一基址成立。
  withShellSeam('./vendor/xterm/', 'file:///C:/app/shell/drive-u36-1440x900-0.html', () => {
    assert.equal(xtermAssetPath('addon-search.mjs'), 'file:///C:/app/shell/vendor/xterm/addon-search.mjs');
  });
});

test('xterm 资产：四个 vendored 文件存在、与安装包逐字节一致、ESM 真的导出 Terminal/FitAddon/SearchAddon', async () => {
  for (const name of VENDORED) {
    assert.ok(existsSync(new URL(`../shell/vendor/xterm/${name}`, import.meta.url)), `missing shell/vendor/xterm/${name}`);
  }
  // 与 host/xterm-assets.js 的四个路由同名：两边是同一份 npm 包的两个出口。
  assert.deepEqual(
    XTERM_ASSET_ROUTES.map((route) => route.path.split('/').pop()).sort(),
    VENDORED.slice().sort(),
  );
  for (const route of XTERM_ASSET_ROUTES) {
    const name = route.path.split('/').pop();
    const installed = readFileSync(require.resolve(route.packagePath));
    const vendored = readFileSync(new URL(`../shell/vendor/xterm/${name}`, import.meta.url));
    assert.equal(vendored.compare(installed), 0, `shell/vendor/xterm/${name} drifted from ${route.packagePath}`);
  }
  // 上游许可证随资产一起交付（xterm + 两个 addon）。
  for (const license of ['LICENSE', 'LICENSE.addon-fit', 'LICENSE.addon-search']) {
    assert.ok(existsSync(new URL(`../shell/vendor/xterm/${license}`, import.meta.url)), `missing ${license}`);
  }

  const xterm = await import(new URL('../shell/vendor/xterm/xterm.mjs', import.meta.url));
  const fit = await import(new URL('../shell/vendor/xterm/addon-fit.mjs', import.meta.url));
  const search = await import(new URL('../shell/vendor/xterm/addon-search.mjs', import.meta.url));
  assert.equal(typeof (xterm.Terminal ?? xterm.default?.Terminal), 'function');
  assert.equal(typeof (fit.FitAddon ?? fit.default?.FitAddon), 'function');
  assert.equal(typeof (search.SearchAddon ?? search.default?.SearchAddon), 'function');
});

test('xterm 资产：CSP 只放宽同源样式——script-src 仍 self、connect-src 仍 none、无远程源', () => {
  const html = read('shell/window.html');
  const match = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/u.exec(html);
  assert.ok(match !== null, 'window.html must carry the CSP meta');
  const csp = match[1];
  assert.match(csp, /style-src 'self' 'unsafe-inline'/u, 'xterm.css is a same-origin file');
  assert.match(csp, /script-src 'self'/u);
  assert.match(csp, /connect-src 'none'/u);
  assert.ok(!/https?:/iu.test(csp), 'no remote origin may enter the CSP');
});

test('xterm 资产：壳的接缝都提供同一个 vendored 基址', () => {
  // K1 后权威接缝是生产工厂；preload 与驱动 preload 只是它的暴露者，host.mjs 为旧 preload 兜底。
  const kernel = read('shell/preload-kernel.mjs');
  assert.match(kernel, /vendorBase/u, '生产 kernel 必须给 assets.vendorBase');
  assert.match(kernel, /\.\/vendor\/xterm/u, '指向 shell/vendor/xterm');
  for (const [file, label] of [
    ['shell/preload.mjs', 'preload'],
    ['scripts/u36/capture/preload-u36.mjs', 'drive preload'],
  ]) {
    assert.match(read(file), /createPreloadKernel\(ipcRenderer\)/u, `${label} 必须复用生产工厂`);
  }
  const host = read('shell/host.mjs');
  assert.match(host, /vendorBase/u, 'host.mjs 为旧 preload 兜底 assets.vendorBase');
  assert.match(host, /\.\/vendor\/xterm/u, 'host 兜底指向 shell/vendor/xterm');
  assert.ok(!/vendorBase/u.test(read('scripts/u36/capture/drive-boot.js')), '驱动页不再自己造接缝');
});
