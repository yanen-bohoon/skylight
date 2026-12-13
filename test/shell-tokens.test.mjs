// U32：设计令牌与令牌桥（UI 规格 §7.1–§7.5）。
//
// 断言一律扫**真实文件**，不在这里抄一份期望值：桥表的右侧必须是 `shell/window.html`
// 真有的壳令牌，壳样式块里除令牌声明区外不许出现颜色字面量。抄一份期望值等于把 bug
// 复制到测试里——两边一起错，测试照样绿。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHELL_TOKEN_CSS, SHELL_TOKEN_NAMES, TOKEN_BRIDGE } from '../client-src/lib/shell-tokens.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

const WINDOW_HTML = 'shell/window.html';
const PANEL_CSS = 'client-src/lib/panel-css.js';
const TOKENS_MJS = 'shell/tokens.mjs';

/** 一份源码里用到的令牌名（`--dsw-*` / `--dsl-*` / `--ds-*`）。 */
function tokenNames(text) {
  return new Set([...text.matchAll(/--d(?:sw|sl|s)-[a-zA-Z0-9-]+/g)].map(match => match[0]));
}

/**
 * 注释里会写家族通配（`panel-css.js` 第 56 行的「--dsw-font-* is DSH's ladder」就是），
 * 那不是令牌。这里只去掉注释文本，不改任何值。
 */
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

test('tokens: every --dsw-* used by client-src resolves through the bridge table', () => {
  const declared = new Set(Object.keys(TOKEN_BRIDGE));

  // 使用点从真实源码里收：面板样式（`--dsl-*` 的唯一来源就在这里）与渲染层脚本。
  const uses = new Set();
  for (const rel of ['client-src/lib/panel-css.js', 'client-src/ui/panel.js', 'client-src/ui/log-view.js']) {
    for (const name of tokenNames(withoutComments(read(rel)))) uses.add(name);
  }

  const unresolved = [...uses].filter(name => /^--ds(?:w|s)-/.test(name) && !declared.has(name));

  assert.deepEqual(unresolved, [], `these tokens would resolve to nothing inside the shell:\n${unresolved.join('\n')}`);
  assert.ok(uses.has('--dsw-alias-bg-primary'), 'the scan must really see the --dsw-* family');

  // 桥的目标必须是 window.html 里真有的 `--sh-*`（不许指向不存在的壳令牌）。
  const htmlNames = new Set([...read(WINDOW_HTML).matchAll(/^\s*(--sh-[a-zA-Z0-9-]+)\s*:/gm)].map(m => m[1]));
  const dangling = Object.entries(TOKEN_BRIDGE).filter(([, target]) => !htmlNames.has(target));
  assert.deepEqual(dangling, [], 'bridge targets must be --sh-* tokens declared in shell/window.html');

  // 两处显式覆盖逐字（§7.5 末行）。
  for (const [token, value] of [['--dsl-log-row-h', '27px'], ['--dsl-on-primary', '#FFFFFF']]) {
    assert.ok(SHELL_TOKEN_CSS.includes(`  ${token}: ${value};`), `${token} must be overridden to ${value}`);
  }
});

// 面板样式里每一个 `--dsl-*` 都必须"解析得到"：要么它自己就是定义（`--dsl-x: …`），
// 要么它定义里的 `var(--dsw-y)` 在桥表里。这一条防的是"插件加了一个新 --dsl-*，
// 桥没跟上 → 壳里这个颜色是空的"。
test('tokens: every --dsw-* that panel-css depends on is in the bridge', () => {
  const panel = read(PANEL_CSS);
  const bridge = new Set(Object.keys(TOKEN_BRIDGE));

  // 只认 `--dsl-*: var(--dsw-a…)` 这类定义里的依赖，外加 CSS 正文里的直接引用。
  const deps = new Set([...panel.matchAll(/var\(\s*(--dsw-[a-zA-Z0-9-]+)/g)].map(m => m[1]));
  const missing = [...deps].filter(name => !bridge.has(name));

  assert.deepEqual(missing, [], `panel-css needs these --dsw-* tokens; the bridge does not define them:\n${missing.join('\n')}`);
});

test('tokens: no literal color outside --sh-* in shell styles', () => {
  const html = read(WINDOW_HTML);
  const styleBlocks = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]);
  assert.ok(styleBlocks.length > 0, 'shell/window.html must carry its styles in a <style> block');

  const COLOR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g;
  const offenders = [];
  for (const block of styleBlocks) {
    // 令牌声明区（generated 起点到 end）是唯一允许出现颜色字面量的地方。
    const open = block.indexOf('@sh-tokens:generated');
    const close = block.indexOf('@sh-tokens:end');
    assert.ok(open >= 0 && close > open, 'the token declaration block must be marked');
    const rest = `${block.slice(0, open)}${block.slice(close)}`;
    for (const match of rest.matchAll(COLOR)) {
      const line = rest.slice(0, match.index).split('\n').length;
      offenders.push(`${match[0]} (line ${line})`);
    }
  }

  assert.deepEqual(offenders, [], `shell styles may only colour through --sh-* tokens:\n${offenders.join('\n')}`);
});

test('tokens: the bridge lands concrete values, never a self-referential var (U36 B1)', () => {
  const declarations = [...SHELL_TOKEN_CSS.matchAll(/^\s*(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/gm)]
    .map(match => [match[1], match[2].trim()]);
  assert.ok(declarations.length > 0, 'the bridge must declare tokens');

  // 自定义属性在自己值里引用自己 = 循环引用；CSS 会把整条声明作废（真窗口里就是全空）。
  // 跨令牌引用（例如阴影引用 --sh-border-2）是合法的，不属于 B1 的那种自引用。
  const selfRefs = declarations.filter(([name, value]) => value.includes(`var(${name})`) || value.includes(`var(${name} `) || value.includes(`var(${name},`));
  assert.deepEqual(selfRefs, [], `self-referential token declarations resolve to nothing: ${selfRefs.map(([name]) => name).join(', ')}`);
});

test('tokens: shell/window.html declares the §7 token set from shell/tokens.mjs', () => {
  const html = read(WINDOW_HTML);
  const declared = new Map([...html.matchAll(/^\s*(--sh-[a-zA-Z0-9-]+)\s*:\s*(.+?);\s*$/gm)].map(m => [m[1], m[2]]));

  const tokens = read(TOKENS_MJS);
  const single = new Map([...tokens.matchAll(/'(--sh-[a-zA-Z0-9-]+)': '([^']*)'/g)].map(m => [m[1], m[2]]));

  assert.deepEqual(SHELL_TOKEN_NAMES.slice().sort(), [...single.keys()].sort(), 'the export list and the source file agree');
  assert.deepEqual([...declared.keys()].sort(), [...single.keys()].sort(), 'window.html declares exactly the token set');

  const drift = [...single].filter(([name, value]) => declared.get(name) !== value);
  assert.deepEqual(drift, [], 'window.html values drift from shell/tokens.mjs — regenerate the token block');

  const bridgeDeclared = [...SHELL_TOKEN_CSS.matchAll(/^\s*(--[a-zA-Z0-9-]+)\s*:/gm)].map(m => m[1]);
  assert.equal(new Set(bridgeDeclared).size, bridgeDeclared.length, 'the bridge declares each token once');
});
