// U32 / 0041：设计令牌与令牌桥（UI 规格 §7.1–§7.5）。
//
// 断言一律扫**真实文件**，不在这里抄一份期望值：桥表的右侧必须是 `client-src/lib/tokens.js`
// 真有的壳令牌。抄一份期望值等于把 bug 复制到测试里——两边一起错，测试照样绿。
// 0041 起令牌源分深、浅两套：浅色只覆盖深色已有的名字；桥只允许引用壳令牌，不重复声明值。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHELL_LIGHT_TOKENS, SHELL_TOKENS } from '../client-src/lib/tokens.js';
import { SHELL_TOKEN_CSS, SHELL_TOKEN_NAMES, TOKEN_BRIDGE } from '../client-src/lib/shell-tokens.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

const PANEL_CSS = 'client-src/lib/panel-css.js';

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

  // 桥的目标必须是两套色板里真有的 `--sh-*`（不许指向不存在的壳令牌）。
  const paletteNames = new Set([...Object.keys(SHELL_TOKENS), ...Object.keys(SHELL_LIGHT_TOKENS)]);
  const dangling = Object.entries(TOKEN_BRIDGE).filter(([, target]) => !paletteNames.has(target));
  assert.deepEqual(dangling, [], 'bridge targets must be --sh-* tokens declared in client-src/lib/tokens.js');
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

test('tokens: the bridge references shell tokens instead of redeclaring their values', () => {
  const declarations = [...SHELL_TOKEN_CSS.matchAll(/^\s*(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/gm)]
    .map(match => [match[1], match[2].trim()]);
  assert.ok(declarations.length > 0, 'the bridge must declare tokens');

  // 0041：桥里不再出现 `--sh-*` 的值声明——那条由 tokens.js 唯一持有。
  const shellDeclarations = declarations.filter(([name]) => name.startsWith('--sh-'));
  assert.deepEqual(shellDeclarations, [], 'the bridge must not redeclare --sh-* values');

  // 映射值一律是 `var(--sh-*)`，同一张表因此跟着 data-sh-theme 换色板。
  const mappings = declarations.filter(([name]) => !name.startsWith('--dsl-'));
  const notReferences = mappings.filter(([, value]) => !/^var\(--sh-[a-zA-Z0-9-]+\)$/.test(value));
  assert.deepEqual(notReferences, [], `bridge mappings must reference --sh-* tokens:\n${notReferences.map(([name]) => name).join(', ')}`);

  // 自定义属性在自己值里引用自己 = 循环引用；CSS 会把整条声明作废。
  const selfRefs = declarations.filter(([name, value]) => value.includes(`var(${name})`) || value.includes(`var(${name} `) || value.includes(`var(${name},`));
  assert.deepEqual(selfRefs, [], `self-referential token declarations resolve to nothing: ${selfRefs.map(([name]) => name).join(', ')}`);

  // 两处显式覆盖逐字（§7.5 末行）。
  for (const [token, value] of [['--dsl-log-row-h', '27px'], ['--dsl-on-primary', '#FFFFFF']]) {
    assert.ok(SHELL_TOKEN_CSS.includes(`  ${token}: ${value};`), `${token} must be overridden to ${value}`);
  }
});

test('tokens: DSH-aligned radius, elevation and border tokens are bridged', () => {
  // 0041 的对齐口径：28 / 20 / 三个 elevation / 第四边框档必须由桥交给插件。
  for (const [token, target] of [
    ['--dsw-radius-xl', '--sh-radius-xl'],
    ['--dsw-radius-panel', '--sh-radius-panel'],
    ['--dsw-elevation-soft', '--sh-elevation-soft'],
    ['--dsw-elevation-panel', '--sh-elevation-panel'],
    ['--dsw-elevation-prominent', '--sh-elevation-prominent'],
    ['--dsw-alias-border-l4', '--sh-border-l4'],
  ]) {
    assert.equal(TOKEN_BRIDGE[token], target, `${token} must map to ${target}`);
  }
});

test('tokens: light palette only overrides names defined by the dark palette', () => {
  // 令牌名单：深色全集 + 浅色覆盖，且浅色不发明深色没有的新名字。
  assert.deepEqual(SHELL_TOKEN_NAMES.slice().sort(), [...new Set([...Object.keys(SHELL_TOKENS), ...Object.keys(SHELL_LIGHT_TOKENS)])].sort(),
    'the export list and the source file agree');
  const lightOnly = Object.keys(SHELL_LIGHT_TOKENS).filter(name => !Object.prototype.hasOwnProperty.call(SHELL_TOKENS, name));
  assert.deepEqual(lightOnly, [], 'the light palette may only override existing --sh-* names');

  // 浅色必须覆盖所有会随主题变的颜色类令牌，而不是只换一两个。
  for (const name of [
    '--sh-bg-0', '--sh-bg-1', '--sh-bg-2', '--sh-bg-3', '--sh-bg-4',
    '--sh-text-1', '--sh-text-2', '--sh-text-3',
    '--sh-accent', '--sh-success', '--sh-warn', '--sh-danger',
    '--sh-agent', '--sh-human',
    '--sh-border-1', '--sh-border-2', '--sh-border-3', '--sh-border-l4',
    '--sh-focus', '--sh-scrim',
    '--sh-elevation-soft', '--sh-elevation-panel', '--sh-elevation-prominent',
    '--sh-shadow-1', '--sh-shadow-2', '--sh-shadow-3',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(SHELL_LIGHT_TOKENS, name), `the light palette must define ${name}`);
  }

  const bridgeDeclared = [...SHELL_TOKEN_CSS.matchAll(/^\s*(--[a-zA-Z0-9-]+)\s*:/gm)].map(m => m[1]);
  assert.equal(new Set(bridgeDeclared).size, bridgeDeclared.length, 'the bridge declares each token once');
});
