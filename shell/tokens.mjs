// 壳的设计令牌（UI 规格 §7，壳自有）。
//
// 挂在 `.sh-root` 上、只此一份：`shell/window.html` 用它画外框，令牌桥
// （`client-src/lib/shell-tokens.js`）用它给沿用页面的 `--dsw-*` 取值。
// 值逐字取自 §7.1–§7.4，**不许**读任何 DSH 注入的变量——壳里没有 DSH。

/** §7.1 颜色（语义命名，深色单主题）。 */
export const SHELL_TOKENS = Object.freeze({
  /* 底色与文字 */
  '--sh-bg-0': '#0E1013',
  '--sh-bg-1': '#14161B',
  '--sh-bg-2': '#1A1D24',
  '--sh-bg-3': '#22262F',
  '--sh-bg-4': '#2A2F3A',
  '--sh-text-1': '#E7E9EC',
  '--sh-text-2': '#A4AAB5',
  '--sh-text-3': '#7C8290',
  '--sh-text-on-accent': '#FFFFFF',
  /* 强调 / 状态 */
  '--sh-accent': '#4C8DFF',
  '--sh-accent-hover': '#6BA1FF',
  '--sh-accent-soft': 'rgba(76,141,255,.14)',
  '--sh-success': '#35C08A',
  '--sh-success-ink': '#6FD9AF',
  '--sh-success-soft': 'rgba(53,192,138,.14)',
  '--sh-warn': '#E0A02A',
  '--sh-warn-ink': '#EFC060',
  '--sh-warn-soft': 'rgba(224,160,42,.14)',
  '--sh-danger': '#F2555A',
  '--sh-danger-ink': '#FF8A8E',
  '--sh-danger-soft': 'rgba(242,85,90,.14)',
  /* 来源徽标（agent 紫 / 人工琥珀） */
  '--sh-agent': '#A78BFA',
  '--sh-agent-soft': 'rgba(167,139,250,.14)',
  '--sh-human': '#E5A54B',
  '--sh-human-soft': 'rgba(229,165,75,.14)',
  /* 线、focus、遮罩 */
  '--sh-border-1': 'rgba(255,255,255,.06)',
  '--sh-border-2': 'rgba(255,255,255,.10)',
  '--sh-border-3': 'rgba(255,255,255,.16)',
  '--sh-focus': 'rgba(76,141,255,.55)',
  '--sh-scrim': 'rgba(0,0,0,.55)',

  /* §7.2 字号阶梯（复合 `font` 值，含字族引用） */
  '--sh-font-11': '500 11px/16px var(--sh-font-ui)',
  '--sh-font-12': '400 12px/18px var(--sh-font-ui)',
  '--sh-font-12-strong': '500 12px/18px var(--sh-font-ui)',
  '--sh-font-13': '400 13px/20px var(--sh-font-ui)',
  '--sh-font-13-strong': '500 13px/20px var(--sh-font-ui)',
  '--sh-font-14-strong': '500 14px/22px var(--sh-font-ui)',
  '--sh-font-16-strong': '600 16px/24px var(--sh-font-ui)',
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
  /* §7.3 圆角（4 6 8 12 16） */
  '--sh-radius-1': '4px',
  '--sh-radius-2': '6px',
  '--sh-radius-3': '8px',
  '--sh-radius-4': '12px',
  '--sh-radius-5': '16px',
  '--sh-radius-pill': '999px',
  /* §7.3 阴影 / 发丝线 */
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
  '--sh-titlebar-h': '48px',
  '--sh-tabbar-h': '36px',
  '--sh-actionrow-h': '32px',
  '--sh-sidebar-w': '264px',
  '--sh-sidebar-header-h': '40px',
  '--sh-row-project': '28px',
  '--sh-row-agent': '26px',
  '--sh-row-session': '26px',
  '--sh-indent': '14px',
  '--sh-icon-1': '12px',
  '--sh-icon-2': '14px',
  '--sh-icon-3': '16px',
  '--sh-control-h': '28px',
  '--sh-z-menu': '20',
  '--sh-z-dialog': '30',
  '--sh-z-toast': '40',
});
