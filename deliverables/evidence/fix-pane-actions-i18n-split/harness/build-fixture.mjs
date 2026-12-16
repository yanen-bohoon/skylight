// 一次性自测工具：把 client.js 与真实 React 19 打成浏览器可用的 ESM，供 320px 越界量测复用。
// 不随仓库交付（_selftest/ 用完删除）。
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const g = 'C:/Users/Administrator/AppData/Roaming/npm/node_modules';
const out = path.resolve(import.meta.dirname, 'fixture');

const read = p => fs.readFileSync(p, 'utf8');

// npm 的 react / react-dom CJS 包是生产构建，包一层最小 CJS 注册表。
function cjsModule(id, file, deps) {
  return `const ${id} = (() => {
  const module = { exports: {} };
  const exports = module.exports;
  const require = (name) => {
${deps.map(([name, expr]) => `    if (name === '${name}') return ${expr};`).join('\n')}
    throw new Error('unexpected require: ' + name);
  };
${read(path.join(g, file)).replace(/^/gm, '  ')}
  return module.exports;
})();`;
}

const reactCjs = cjsModule('ReactCjs', 'react/cjs/react.production.js', []);
const schedCjs = cjsModule('SchedCjs', 'react-dom/node_modules/scheduler/cjs/scheduler.production.js', []);
// react-dom-client 会 require('react-dom')：顶层 react-dom 包只是转出 client 的那个入口。
const reactDomCjs = cjsModule('ReactDomCjs', 'react-dom/cjs/react-dom.production.js', [['react', 'ReactCjs']]);
const reactDomClient = cjsModule('ReactDomClientCjs', 'react-dom/cjs/react-dom-client.production.js', [
  ['react', 'ReactCjs'],
  ['scheduler', 'SchedCjs'],
  ['react-dom', 'ReactDomCjs'],
]);

const bundle = read(path.join(root, 'client.js'));
const indexHtml = read(path.join(import.meta.dirname, 'index.html'));

// 先清掉上一轮产物再写，否则新写的文件会被自己的清理循环删掉。
fs.mkdirSync(out, { recursive: true });
for (const file of fs.readdirSync(out)) {
  if (file.endsWith('.js') || file.endsWith('.html')) fs.rmSync(path.join(out, file), { force: true });
}

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'react.js'), `${reactCjs}\nexport default ReactCjs;\nexport const { createElement, useSyncExternalStore, useState, useEffect, useRef, useMemo, useCallback, Fragment, createContext, useContext, Children } = ReactCjs;\n`);
fs.writeFileSync(path.join(out, 'scheduler.js'), `${schedCjs}\nexport default SchedCjs;\n`);
// 关键：react-dom 必须复用 react.js 那一份 React 实例。上一版把 react 的 CJS 再内联进来，
// 于是 react-dom 与面板各持一个 React 模块、hooks 的 dispatcher 对不上（useEffect 读到 null）。
fs.writeFileSync(path.join(out, 'react-dom-client.js'), `import ReactCjs from './react.js';\nimport SchedCjs from './scheduler.js';\n${reactDomCjs}\n${reactDomClient}\nexport default ReactDomClientCjs;\nexport const { createRoot, hydrateRoot } = ReactDomClientCjs;\n`);
// client.js 走 DSH 的模块加载器：拦下 load 调用拿到 factory。
fs.writeFileSync(path.join(out, 'client-bundle.js'), `const registry = [];
window.__ModuleLoader__ = { load: entry => registry.push(entry) };\n${bundle}\nexport default registry[0];\n`);
fs.writeFileSync(path.join(out, 'index.html'), indexHtml);
fs.copyFileSync(path.join(import.meta.dirname, 'app.js'), path.join(out, 'app.js'));
// 直接引用源码模块，避免为了几个常量重新内联 panel-css。
const src = p => path.join(root, 'client-src', p).replace(/\\/g, '/');
for (const [p, as] of [
  ['lib/no-model.js', 'no-model.js'],
  ['lib/i18n.js', 'i18n.js'],
  ['lib/snapshots.js', 'snapshots.js'],
  ['lib/settings-constants.js', 'settings-constants.js'],
  ['lib/model-constants.js', 'model-constants.js'],
]) {
  fs.copyFileSync(src(p), path.join(out, as));
}
console.log(`fixture ready: ${out}`);