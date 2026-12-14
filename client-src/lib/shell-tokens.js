// 令牌桥（UI 规格 §7.5）：让沿用的插件页面跟着壳的色板走，且不改插件一个字。
//
// 沿用的 14 个区块（pane / 日志墙 / 标签页 / 弹层）消费的是 `--dsl-*`，而
// `client-src/lib/panel-css.js` 把每个 `--dsl-*` 定义成 `var(--dsw-*)`（DSH 宿主变量）。
// 壳里没有 DSH 注入，那些 `--dsw-*` 会解析为空 → 底色透明、文字继承默认色，页面当场塌。
// 所以桥必须自己把 `--dsw-*` 一一定义出来，值全部落到壳令牌。
//
// 0041：桥只保留 `--dsw-* → var(--sh-*)` 映射与两处显式覆盖，不再重复声明 `--sh-*` 的值
// ——深/浅两套色板只在 `shell/window.html` 的生成区里声明，桥的同一张映射表因此自动
// 跟随根上的 `data-sh-theme`。

import { SHELL_LIGHT_TOKENS, SHELL_TOKENS } from '../../shell/tokens.mjs';

/**
 * §7.5 表的 `--dsw-*` 一行行照抄：左键是插件要的变量，右键是它的壳令牌。
 * 单条来源（`panel-css.js` 的 `--dsl-*` 定义）由测试按文件实测，不在这里重抄。
 */
const BRIDGE_TABLE = Object.freeze([
  ['--dsw-alias-bg-base', '--sh-bg-0'],
  ['--dsw-alias-bg-layer-1', '--sh-bg-1'],
  ['--dsw-alias-bg-layer-2', '--sh-bg-2'],
  ['--dsw-alias-bg-layer-3', '--sh-bg-3'],
  // 这一条必须由桥给值：插件里 `--dsl-ai-soft` 的唯一兜底就是 bg-primary，DSH 里它已失效，
  // 桥不给值 → `color-mix(...)` 拿不到底 → 计算的 `background` 无效 → AI 徽标底色透明。
  ['--dsw-alias-bg-primary', '--sh-bg-1'],
  ['--dsw-alias-label-primary', '--sh-text-1'],
  ['--dsw-alias-label-secondary', '--sh-text-2'],
  ['--dsw-alias-label-tertiary', '--sh-text-3'],
  ['--dsw-alias-label-on-color', '--sh-text-on-accent'],
  ['--dsw-alias-border-l1', '--sh-border-1'],
  ['--dsw-alias-border-l2', '--sh-border-2'],
  ['--dsw-alias-border-l3', '--sh-border-3'],
  ['--dsw-alias-border-l4', '--sh-border-l4'],
  ['--dsw-alias-state-business-primary', '--sh-accent'],
  ['--dsw-alias-button-primary-hover', '--sh-accent-hover'],
  ['--dsw-alias-state-success-primary', '--sh-success'],
  ['--dsw-alias-state-warn-primary', '--sh-warn'],
  ['--dsw-alias-state-error-primary', '--sh-danger'],
  ['--dsw-alias-interactive-bg-hover', '--sh-bg-2'],
  ['--dsw-alias-json-tree-keyword', '--sh-agent'],
  // 圆角：DSH 的 4/8/12/16/20/28 即 --sh-radius-1/3/4/5/xl/panel。
  ['--dsw-radius-xs', '--sh-radius-1'],
  ['--dsw-radius-sm', '--sh-radius-3'],
  ['--dsw-radius-md', '--sh-radius-4'],
  ['--dsw-radius-lg', '--sh-radius-5'],
  ['--dsw-radius-xl', '--sh-radius-xl'],
  ['--dsw-radius-panel', '--sh-radius-panel'],
  // 高度：三个 elevation 直接取壳令牌（深/浅色板各自给值，含 0.5px 描边）。
  ['--dsw-elevation-soft', '--sh-elevation-soft'],
  ['--dsw-elevation-panel', '--sh-elevation-panel'],
  ['--dsw-elevation-prominent', '--sh-elevation-prominent'],
  ['--dsw-font-family', '--sh-font-ui'],
  ['--ds-font-family-code', '--sh-font-mono'],
  // 6 个字体复合 token（UI-TYPOGRAPHY 在用，名字取自 docs/UI-TYPOGRAPHY.md 的阶梯表，§7.5 的
  // 映射顺序是 14-strong / 16-strong / 14-strong / 13-strong / 12-strong / 11；空状态标题与
  // 产品名共用 s-strong-14，所以这里只有 5 个名字，第 6 个条件由 xxxs-strong-11 补齐）：
  ['--dsw-font-s-strong-14', '--sh-font-14-strong'],
  ['--dsw-font-base-strong-16', '--sh-font-16-strong'],
  ['--dsw-font-xs-strong-13', '--sh-font-13-strong'],
  ['--dsw-font-xxs-strong-12', '--sh-font-12-strong'],
  ['--dsw-font-xxxs-strong-11', '--sh-font-11'],
  // 插件实际在用、但 §7.5 表未列的一条（`ui/log-view.js` 的告警文字）：桥的目标是
  // "壳内所有 --dsw-* 都有值"，它落在同义的警告色上。
  ['--dsw-alias-state-warning-primary', '--sh-warn'],
]);

/**
 * 只有这两处需要显式覆盖（§7.5 末行）：其余 `--dsl-*` 由上面的 `--dsw-*` 自动解析。
 *   - 日志行高沿用现有 27px（§7.2 里 `--sh-font-mono-11` 也写的是 27px 行高）；
 *   - 主按钮文字恒为白，不走别名——别名在浅色主题里会跟着翻。
 */
const EXPLICIT_DSL = Object.freeze({
  '--dsl-log-row-h': '27px',
  '--dsl-on-primary': '#FFFFFF',
});

/** 壳令牌名单（测试用它核对"壳令牌一个不少"）：深色全集 + 浅色覆盖。 */
export const SHELL_TOKEN_NAMES = Object.freeze([
  ...new Set([...Object.keys(SHELL_TOKENS), ...Object.keys(SHELL_LIGHT_TOKENS)]),
]);

/** 桥表所有左侧（`--dsw-*` / `--ds-font-*`）到壳令牌的映射，供测试与渲染共用。 */
export const TOKEN_BRIDGE = Object.freeze(Object.fromEntries(BRIDGE_TABLE));

/** 把桥表渲染成一段声明体：右侧一律引用壳令牌，值由当前色板解析。 */
function renderTokenBridge() {
  const lines = [];
  for (const [token, target] of BRIDGE_TABLE) {
    if (typeof SHELL_TOKENS[target] !== 'string' && typeof SHELL_LIGHT_TOKENS[target] !== 'string') {
      throw new Error(`token bridge: ${token} maps to unknown ${target}`);
    }
    lines.push(`  ${token}: var(${target});`);
  }
  for (const [token, value] of Object.entries(EXPLICIT_DSL)) lines.push(`  ${token}: ${value};`);
  return lines.join('\n');
}

/**
 * 桥的 CSS：`.sh-root` 上的 `--dsw-*` / `--dsl-*`（沿用页面用）。
 * 0041：不再声明 `--sh-*`——壳令牌的唯一来源是 `shell/tokens.mjs`（生成到
 * `shell/window.html`），同一张映射表因此跟着 `[data-sh-theme]` 换色板。
 */
export const SHELL_TOKEN_CSS = [
  '.sh-root {',
  renderTokenBridge(),
  '}',
].join('\n');
