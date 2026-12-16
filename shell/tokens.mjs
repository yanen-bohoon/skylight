// 壳的设计令牌（UI 规格 §7，壳自有）。
//
// 挂在 `.sh-root` 上、只此一份：`shell/window.html` 用它画外框，令牌桥
// （`client-src/lib/shell-tokens.js`）用它给沿用页面的 `--dsw-*` 取值。
// 值逐字取自 §7.1–§7.4，**不许**读任何 DSH 注入的变量——壳里没有 DSH。
//
// 0041：令牌源扩为深、浅两套。`SHELL_TOKENS` 是深色（也是缺省）与主题无关的尺寸/字阶；
// `SHELL_LIGHT_TOKENS` 只覆盖浅色下需要换值的颜色、边框与阴影，浅色块由根上的
// `data-sh-theme="light"` 选中。两套都不含 DSH 变量引用，桥只做 `--dsw-* → var(--sh-*)`。

/**
 * §7.1 颜色（深色，缺省）与 §7.2–§7.4 的尺寸 / 字阶 / 圆角 / 高度 / 布局。
 *
 * 2026-12-15 验收：深色槽位改为 DSH 深色的**实际色板**（取 `design-platform.css`）——
 * bg-base/layer-1/2/3 = neutral-bluish 950/875/850/800，正文 50/300/400，边框 6/12/16/20%
 * 白，业务色 deepseek-400，状态 green/amber/red 的 500/400 档；侧栏单独取
 * `specific-sidebar-fill`（neutral-bluish-900）。尺寸/字阶/圆角/高度不变。
 */
export const SHELL_TOKENS = Object.freeze({
  /* 底色与文字 */
  '--sh-bg-0': '#151517',
  '--sh-bg-1': '#232324',
  '--sh-bg-2': '#2C2C2E',
  '--sh-bg-3': '#353638',
  '--sh-bg-4': '#43454A',
  /* 外观三选一（DSH AppearanceRow 的精确取色：bg-module-platform / hover / selected fill / border） */
  '--sh-appearance-cube': '#353638',
  '--sh-appearance-cube-hover': 'rgba(255,255,255,.08)',
  '--sh-appearance-selected': '#43454A',
  '--sh-appearance-selected-border': '#979DA6',
  /* 壳 chrome（顶栏 + 侧栏）共用底：DSH specific-sidebar-fill（neutral-bluish-900），
     比 layer-1 更沉，顶栏与侧栏连成一块、看不出接缝。 */
  '--sh-bg-sidebar': '#1B1B1C',
  '--sh-text-1': '#F9FAFB',
  /* 验收：产品名用纯白（浅色下换深字，白底才看得见）。 */
  '--sh-text-brand': '#FFFFFF',
  '--sh-text-2': '#CFD3D6',
  '--sh-text-3': '#ADB2B8',
  '--sh-text-on-accent': '#FFFFFF',
  /* 强调 / 状态（DSH dark：deepseek-400 / green-500 / amber-500 / red-400） */
  '--sh-accent': '#7AAAFF',
  '--sh-accent-hover': '#5686FE',
  '--sh-accent-soft': 'rgba(122,170,255,.14)',
  '--sh-success': '#22C55E',
  '--sh-success-ink': '#4ED17E',
  '--sh-success-soft': 'rgba(34,197,94,.14)',
  '--sh-warn': '#F59E0B',
  '--sh-warn-ink': '#F7AD31',
  '--sh-warn-soft': 'rgba(245,158,11,.14)',
  '--sh-danger': '#F25A5A',
  '--sh-danger-ink': '#F25A5A',
  '--sh-danger-soft': 'rgba(242,90,90,.14)',
  /* 来源徽标（agent 紫 / 人工琥珀）：DSH violet-400 / amber-400 */
  '--sh-agent': '#A78BFA',
  '--sh-agent-soft': 'rgba(167,139,250,.14)',
  '--sh-human': '#F7AD31',
  '--sh-human-soft': 'rgba(247,173,49,.14)',
  /* 线、focus、遮罩：border-1..3 按 DSH 的 6/12/16%，border-l4 是第四个边框档 20%。 */
  '--sh-border-1': 'rgba(255,255,255,.06)',
  '--sh-border-2': 'rgba(255,255,255,.12)',
  '--sh-border-3': 'rgba(255,255,255,.16)',
  '--sh-border-l4': 'rgba(255,255,255,.20)',
  '--sh-focus': 'rgba(122,170,255,.55)',
  '--sh-scrim': 'rgba(0,0,0,.50)',
  /* 侧栏行/段头的悬停与选中底：DSH `interactive-bg-hover`（8% 白），比 bg-3 更轻。 */
  '--sh-interactive-hover': 'rgba(255,255,255,.08)',
  /* 选中会话行：DSH `interactive-bg-selected` 一档（比悬停实，不抢强调色）。 */
  /* 会话悬停详情浮窗（DSH HoverCard）：深色面在深浅主题下都不变；状态点按 DSH StateDot。 */
  '--sh-hovercard-bg': '#2C2C2E',
  '--sh-hovercard-text-1': '#FFFFFF',
  '--sh-hovercard-text-2': '#CFD3D6',
  '--sh-hovercard-text-3': '#ADB2B8',
  '--sh-hovercard-shadow': '0 0 1px 0 rgba(0,0,0,.2), 0 0 4px 0 rgba(0,0,0,.02), 0 12px 32px 0 rgba(0,0,0,.08)',
  '--sh-hovercard-divider': 'rgba(255,255,255,.12)',
  '--sh-hovercard-dot-done': '#22C55E',
  '--sh-hovercard-dot-warn': '#F59E0B',
  '--sh-hovercard-dot-error': '#F25A5A',
  '--sh-hovercard-dot-idle': '#545557',
  /* 会话行右键菜单（DSH MenuSurface / Menu）：半透明模糊面 + elevation-prominent。 */
  '--sh-menu-fill': 'rgba(48,49,54,.64)',
  '--sh-menu-backdrop-filter': 'blur(40px) saturate(150%)',
  '--sh-menu-elevation': '0 0 0 .5px var(--sh-border-3), 0 3px 8px 0 rgba(0,0,0,.04), 0 0 20px 0 rgba(0,0,0,.05)',
  '--sh-menu-label': '#F9FAFB',
  '--sh-menu-icon': '#EBEEF2',
  '--sh-menu-shortcut': '#81858C',
  '--sh-menu-hover-bg': 'rgba(255,255,255,.08)',

  /* §7.2 字号阶梯（复合 `font` 值，含字族引用）。strong 统一 500，11px 行高 14。 */
  /* 2026-12-15 侧栏 1:1 对齐 DSH：行文字 14/20 常规，品牌 18/24 常规 + .04em 字距。 */
  '--sh-font-14': '400 14px/20px var(--sh-font-ui)',
  '--sh-font-brand': '600 18px/24px var(--sh-font-ui)',
  '--sh-font-11': '500 11px/14px var(--sh-font-ui)',
  '--sh-font-12': '400 12px/18px var(--sh-font-ui)',
  '--sh-font-12-strong': '500 12px/18px var(--sh-font-ui)',
  '--sh-font-13': '400 13px/20px var(--sh-font-ui)',
  '--sh-font-13-strong': '500 13px/20px var(--sh-font-ui)',
  '--sh-font-14-strong': '500 14px/22px var(--sh-font-ui)',
  '--sh-font-16-strong': '500 16px/24px var(--sh-font-ui)',
  '--sh-font-mono-12': '500 12px/18px var(--sh-font-mono)',
  '--sh-font-mono-11': '400 11px/16px var(--sh-font-mono)',
  '--sh-font-ui': '"Inter","HarmonyOS Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif',
  '--sh-font-mono': '"Cascadia Mono","JetBrains Mono",Consolas,ui-monospace,monospace',

  /* §7.3 间距（2 4 6 8 12 16 20 24 32，序号即阶梯位） */
  '--sh-space-1': '2px',
  '--sh-space-2': '4px',
  '--sh-space-3': '6px',
  '--sh-space-4': '8px',
  '--sh-space-5': '12px',
  '--sh-space-6': '16px',
  '--sh-space-7': '20px',
  '--sh-space-8': '24px',
  '--sh-space-9': '32px',
  /* §7.3 圆角（4 6 8 12 16 + DSH 的 20 / 28） */
  '--sh-radius-1': '4px',
  '--sh-radius-2': '6px',
  '--sh-radius-3': '8px',
  '--sh-radius-4': '12px',
  '--sh-radius-5': '16px',
  '--sh-radius-xl': '20px',
  '--sh-radius-panel': '28px',
  '--sh-radius-pill': '999px',
  /* §7.3 阴影 / 高度 / 发丝线：elevation 是 DSH 的 0.5px 描边 + 低透明度阴影。 */
  '--sh-elevation-soft': '0 0 0 .5px var(--sh-border-l4), 0 4px 16px rgba(0,0,0,.03), 0 0 24px rgba(0,0,0,.03)',
  '--sh-elevation-panel': '0 0 0 .5px var(--sh-border-l4), 0 3px 8px rgba(0,0,0,.03), 0 0 16px rgba(0,0,0,.02)',
  '--sh-elevation-prominent': '0 0 0 .5px var(--sh-border-l4), 0 3px 8px rgba(0,0,0,.04), 0 0 20px rgba(0,0,0,.05)',
  '--sh-shadow-1': '0 8px 24px rgba(0,0,0,.35), inset 0 0 0 .5px var(--sh-border-2)',
  '--sh-shadow-2': '0 24px 64px rgba(0,0,0,.55), inset 0 0 0 .5px var(--sh-border-2)',
  '--sh-shadow-3': '0 12px 32px rgba(0,0,0,.45)',
  '--sh-hairline': '.5px',
  /* §7.3 动效 */
  '--sh-dur-1': '80ms',
  '--sh-dur-2': '120ms',
  '--sh-dur-3': '180ms',
  '--sh-dur-4': '240ms',
  '--sh-ease-out': 'cubic-bezier(.2,.8,.2,1)',
  '--sh-ease-in-out': 'cubic-bezier(.4,0,.2,1)',

  /* §7.4 布局常量 */
  /* 2026-12-15 对齐 DSH 标题栏：40px（Windows logoRow 同高），侧栏段头 36、行 32、缩进 16。 */
  '--sh-titlebar-h': '40px',
  '--sh-tabbar-h': '36px',
  '--sh-actionrow-h': '32px',
  '--sh-sidebar-w': '302px',
  '--sh-sidebar-header-h': '36px',
  '--sh-row-project': '32px',
  '--sh-row-agent': '32px',
  '--sh-row-session': '32px',
  '--sh-indent': '16px',
  '--sh-icon-1': '12px',
  '--sh-icon-2': '14px',
  '--sh-icon-3': '16px',
  '--sh-control-h': '28px',
  '--sh-z-menu': '20',
  '--sh-z-hovercard': '25',
  '--sh-z-context-menu': '28',
  '--sh-z-dialog': '30',
  '--sh-z-toast': '40',
});

/**
 * 浅色色板（0041）：只覆盖换色后语义不变的令牌——底/字/强调/状态/来源/边框/focus/遮罩/
 * 阴影与 elevation。取值对齐 DSH 浅色：中性浅灰分层、更深的强调与语义 ink、低透明度
 * 边框、约 32% 遮罩；人工琥珀与 agent 紫取浅色下可读的深值。
 */
export const SHELL_LIGHT_TOKENS = Object.freeze({
  /* 底色与文字：白/中性浅灰分层，正文 13.9:1、次要 7.2:1、三级 ≈5:1（对白底）。 */
  '--sh-bg-0': '#FFFFFF',
  '--sh-bg-1': '#FFFFFF',
  '--sh-bg-2': '#F7F8FA',
  '--sh-bg-3': '#F2F4F7',
  '--sh-bg-4': '#E9EDF2',
  /* 外观三选一：DSH 浅色的 module-platform / selected fill / border。 */
  '--sh-appearance-cube': '#F5F6F7',
  '--sh-appearance-cube-hover': 'rgba(38,49,72,.06)',
  '--sh-appearance-selected': '#EBEEF2',
  '--sh-appearance-selected-border': '#61666B',
  '--sh-bg-sidebar': '#FFFFFF',
  '--sh-text-1': '#1F2328',
  '--sh-text-brand': '#1F2328',
  '--sh-text-2': '#4A5563',
  '--sh-text-3': '#667085',
  '--sh-text-on-accent': '#FFFFFF',
  /* 强调 / 状态：比深色更深，白字与白底都过 4.5:1。 */
  '--sh-accent': '#2563EB',
  '--sh-accent-hover': '#1D4ED8',
  '--sh-accent-soft': 'rgba(37,99,235,.10)',
  '--sh-success': '#1A7F37',
  '--sh-success-ink': '#166534',
  '--sh-success-soft': 'rgba(26,127,55,.10)',
  '--sh-warn': '#9A6700',
  '--sh-warn-ink': '#7A4D00',
  '--sh-warn-soft': 'rgba(154,103,0,.12)',
  '--sh-danger': '#CF222E',
  '--sh-danger-ink': '#A40E26',
  '--sh-danger-soft': 'rgba(207,34,46,.10)',
  /* 来源徽标：浅色下用更深的紫/琥珀。 */
  '--sh-agent': '#6D28D9',
  '--sh-agent-soft': 'rgba(109,40,217,.10)',
  '--sh-human': '#B45309',
  '--sh-human-soft': 'rgba(180,83,9,.12)',
  /* 线、focus、遮罩：DSH 浅色 4/10/12/16%，遮罩约 32%。 */
  '--sh-border-1': 'rgba(15,23,42,.04)',
  '--sh-border-2': 'rgba(15,23,42,.10)',
  '--sh-border-3': 'rgba(15,23,42,.12)',
  '--sh-border-l4': 'rgba(15,23,42,.16)',
  '--sh-focus': 'rgba(37,99,235,.55)',
  '--sh-scrim': 'rgba(0,0,0,.32)',
  '--sh-interactive-hover': 'rgba(15,23,42,.06)',
  /* 悬停详情浮窗面与文字保持深色（DSH 同口径），只换状态点色。 */
  '--sh-hovercard-dot-error': '#EC1313',
  '--sh-hovercard-dot-idle': '#D4D4D4',
  /* 右键菜单：DSH 浅色半透明面与标签/图标/快捷键色。 */
  '--sh-menu-fill': 'rgba(252,253,254,.7)',
  '--sh-menu-elevation': '0 0 0 .5px var(--sh-border-1), 0 3px 8px 0 rgba(0,0,0,.04), 0 0 20px 0 rgba(0,0,0,.05)',
  '--sh-menu-label': '#0F1115',
  '--sh-menu-icon': '#353638',
  '--sh-menu-shortcut': '#ADB2B8',
  '--sh-menu-hover-bg': 'rgba(38,49,72,.06)',
  /* 浅色 elevation 的描边用 border-l3（DSH 同口径），阴影仍取 3%–5%。 */
  '--sh-elevation-soft': '0 0 0 .5px var(--sh-border-3), 0 4px 16px rgba(0,0,0,.03), 0 0 24px rgba(0,0,0,.03)',
  '--sh-elevation-panel': '0 0 0 .5px var(--sh-border-3), 0 3px 8px rgba(0,0,0,.03), 0 0 16px rgba(0,0,0,.02)',
  '--sh-elevation-prominent': '0 0 0 .5px var(--sh-border-3), 0 3px 8px rgba(0,0,0,.04), 0 0 20px rgba(0,0,0,.05)',
  '--sh-shadow-1': '0 8px 24px rgba(15,23,42,.10), 0 0 0 .5px var(--sh-border-2)',
  '--sh-shadow-2': '0 24px 64px rgba(15,23,42,.16), 0 0 0 .5px var(--sh-border-2)',
  '--sh-shadow-3': '0 12px 32px rgba(15,23,42,.12)',
});
