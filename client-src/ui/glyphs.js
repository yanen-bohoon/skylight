// Presentational SVG glyphs for the panel chrome.
//
// Pure render functions: no state, no model, no side effects. They read `h`
// from the `lib/ui-runtime` region, so they can live in a region themselves
// (docs/ARCHITECTURE.md: regions may read other regions).

export function SerialLogIcon({ size = 16, active = false } = {}) {
  return h('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto', opacity: active ? 1 : 0.85 },
  },
    // dsh-pane: a pane of glass with a signal on one side and a human cursor
    // on the other. The plugin icon carries the fine scale marks; at tab size
    // they would only turn into noise.
    h('rect', { x: 2.6, y: 4.2, width: 18.8, height: 15.6, rx: 3.2, fill: 'none' }),
    h('path', { d: 'M4.8 14.6h1.8l1.1-2.7 1.6 4.6 1.4-3.3 1 1.4h1.6', fill: 'none' }),
    h('path', { d: 'M15.4 9.6v7.5l1.9-1.7 1.1 2.4 1.4-.6-1.1-2.4h2.3z', fill: 'currentColor', stroke: 'none' }),
  );
}

function WarningGlyph() {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: 15,
    height: 15,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    className: 'dsl-note-glyph',
  },
    h('path', { d: 'M8 2.2 14 13H2L8 2.2Z' }),
    h('path', { d: 'M8 6v3.2' }),
    h('circle', { cx: 8, cy: 11.2, r: 0.7, fill: 'currentColor', stroke: 'none' }),
  );
}

function ToolGlyph({ size = 15, children, viewBox = '0 0 24 24' } = {}, fallbackChildren) {
  return h('svg', {
    viewBox,
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  }, children ?? fallbackChildren);
}

export function SearchGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('circle', { cx: 10.5, cy: 10.5, r: 5.75, key: 'circle' }),
    h('path', { d: 'm15 15 4.2 4.2', key: 'line' }),
  ]);
}

export function PauseGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('rect', { x: 6.5, y: 5, width: 3, height: 14, rx: 1, key: 'left' }),
    h('rect', { x: 14.5, y: 5, width: 3, height: 14, rx: 1, key: 'right' }),
  ]);
}

export function PlayGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [h('path', { d: 'm8 5 10 7-10 7V5Z', key: 'play' })]);
}

export function ClearGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M5 7h14M9 7V5.5h6V7m-8 0 .8 12h8.4L17 7', key: 'body' }),
    h('path', { d: 'M10 10.5v5M14 10.5v5', key: 'lines' }),
  ]);
}

function SaveGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M5 4h11l3 3v13H5V4Z', key: 'outline' }),
    h('path', { d: 'M8 4v6h8V4M8 20v-6h8v6', key: 'detail' }),
  ]);
}

export function CopyGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('rect', { x: 8, y: 8, width: 11, height: 11, rx: 2, key: 'back' }),
    h('path', { d: 'M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3', key: 'front' }),
  ]);
}

function PasteGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('rect', { x: 4.5, y: 5.5, width: 15, height: 15, rx: 2, key: 'board' }),
    h('path', { d: 'M9 5.5V4a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 4v1.5', key: 'clip' }),
    h('path', { d: 'M12 10v5m-2.5-2.5L12 15l2.5-2.5', key: 'arrow' }),
  ]);
}

export function RefreshGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M20 11a8 8 0 0 0-14.9-4L3 10', key: 'left' }),
    h('path', { d: 'M3 5v5h5', key: 'left-head' }),
    h('path', { d: 'M4 13a8 8 0 0 0 14.9 4L21 14', key: 'right' }),
    h('path', { d: 'M21 19v-5h-5', key: 'right-head' }),
  ]);
}

export function HistoryGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M4 12a8 8 0 1 0 2.3-5.7L4 8', key: 'arc' }),
    h('path', { d: 'M4 4v4h4', key: 'arrow' }),
  ]);
}

export function FilterGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M4 5h16l-6.5 7.5V19l-3 1v-7.5L4 5Z', key: 'funnel' }),
  ]);
}

export function SettingsGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M4 7h16M4 17h16', key: 'rails' }),
    h('circle', { cx: 9, cy: 7, r: 2, key: 'top' }),
    h('circle', { cx: 15, cy: 17, r: 2, key: 'bottom' }),
  ]);
}

export function TerminalGlyph({ size = 16 } = {}) {
  return ToolGlyph({ size }, [
    h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2, key: 'frame' }),
    h('path', { d: 'm7 9 3 3-3 3M12 15h5', key: 'prompt' }),
  ]);
}

export function PlusGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [h('path', { d: 'M12 5v14M5 12h14', key: 'plus' })]);
}

/** 圆圈加号：DSH 侧栏「新会话」大按钮的 `IconNewChatOutlineMedium` 同形。 */
/**
 * 新会话按钮的图标：DSH `new-chat-outline` 素材（16 网格、1px 描边的对话气泡加号），
 * 路径取自 dsh-client-ui-primitives 的同一份 SVG，不再用自画的圆圈加号。
 */
export function NewChatGlyph({ size = 16 } = {}) {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  },
  h('path', {
    key: 'bubble',
    d: 'M2.37091 11.2501C1.58745 9.89288 1.32067 8.29835 1.61969 6.76006C1.91872 5.22177 2.76342 3.8433 3.99826 2.87846C5.2331 1.91362 6.77494 1.42737 8.33988 1.50925C9.90482 1.59113 11.3875 2.23562 12.5149 3.32406C13.6425 4.41269 14.3387 5.87206 14.4754 7.4334C14.612 8.99474 14.18 10.5529 13.2587 11.8209C12.3375 13.0888 10.9891 13.9813 9.46194 14.3337C8.18691 14.628 6.85895 14.5294 5.64989 14.0605C5.1712 13.8748 4.76962 13.4932 4.26534 13.3967C3.67413 13.2835 2.95257 13.5598 2.03794 14.3337',
  }),
  h('path', { key: 'plus-v', d: 'M8 5V11' }),
  h('path', { key: 'plus-h', d: 'M5 8H11' }));
}

/** DSH `IconLightOutlineMedium` / `IconDarkOutlineMedium` / `IconFollowsystemOutlineMedium` 的素材。 */
const THEME_ARTWORK = Object.freeze({
  light: Object.freeze([
    'M8.00007 11.8117C10.1052 11.8117 11.8117 10.1052 11.8117 8.00007C11.8117 5.89499 10.1052 4.18848 8.00007 4.18848C5.89499 4.18848 4.18848 5.89499 4.18848 8.00007C4.18848 10.1052 5.89499 11.8117 8.00007 11.8117Z',
    'M13.3899 8H15.1499',
    'M11.8115 11.8115L13.0556 13.0556',
    'M8 13.3901V15.1501',
    'M4.18868 11.8115L2.94458 13.0556',
    'M2.6101 8H0.850098',
    'M4.18868 4.18856L2.94458 2.94446',
    'M8 2.6101V0.850098',
    'M11.8115 4.18856L13.0556 2.94446',
  ]),
  dark: Object.freeze([
    'M14.1127 8.70663C14.2576 8.60602 14.4627 8.71355 14.4386 8.88834C14.2901 9.96567 13.8731 10.9912 13.2229 11.8692C12.479 12.8735 11.4613 13.6421 10.2917 14.0829C9.1222 14.5236 7.85038 14.6179 6.62865 14.3543C5.40692 14.0907 4.28709 13.4805 3.40332 12.5967C2.51955 11.7129 1.90931 10.5931 1.64572 9.37135C1.38212 8.14962 1.47635 6.87779 1.91711 5.70825C2.35787 4.5387 3.12647 3.52103 4.13083 2.77714C5.00878 2.12689 6.03433 1.70994 7.11166 1.5614C7.28645 1.5373 7.39397 1.74238 7.29337 1.88734C6.68703 2.76099 6.37885 3.81241 6.42313 4.88345C6.47392 6.11194 6.98471 7.27645 7.85413 8.14587C8.72355 9.01529 9.88805 9.52608 11.1166 9.57687C12.1876 9.62114 13.239 9.31296 14.1127 8.70663Z',
  ]),
  system: Object.freeze([
    'M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V11.5C1.5 12.0523 1.94772 12.5 2.5 12.5H13.5C14.0523 12.5 14.5 12.0523 14.5 11.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z',
    'M5 14.5H11',
  ]),
});

/**
 * 外观三选一的图标：16 网格、1.3px 描边（`non-scaling-stroke`）。
 * 与 `dsh-client-ui-primitives` 的 `Icon*OutlineMedium` 逐字同形。
 */
export function ThemeGlyph({ mode = 'light', size = 16 } = {}) {
  const paths = THEME_ARTWORK[mode] ?? THEME_ARTWORK.light;
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.3,
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  }, paths.map((d, index) => h('path', {
    key: index,
    d,
    stroke: 'currentColor',
    vectorEffect: 'non-scaling-stroke',
  })));
}

export function CloseGlyph({ size = 12 } = {}) {  return ToolGlyph({ size }, [h('path', { d: 'm6 6 12 12M18 6 6 18', key: 'close' })]);
}

export function ChevronGlyph({ size = 14 } = {}) {
  return ToolGlyph({ size }, [h('path', { d: 'm6 9 6 6 6-6', key: 'chevron' })]);
}

export function ChevronRightGlyph({ size = 14 } = {}) {
  return ToolGlyph({ size }, [h('path', { d: 'm9 6 6 6-6 6', key: 'chevron' })]);
}

/** 壳 chrome 的电源键（P6 入口）；替代旧窗口骨架里的 `⏻` 字形。 */
export function PowerGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M12 3v9', key: 'stem' }),
    h('path', { d: 'M7.1 6.4a7 7 0 1 0 9.8 0', key: 'arc' }),
  ]);
}

/** 会话树：项目行。 */
/**
 * DSH 侧栏项目文件夹（`folder-close`）：16 视图框、1px 描边。
 * 路径原样取自 DSH `dsh-client-ui-primitives` 的 `folder-close` 素材。
 */
export function FolderClosedGlyph({ size = 16 } = {}) {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  },
    h('path', {
      key: 'body',
      d: 'M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059Z',
      vectorEffect: 'non-scaling-stroke',
    }),
    h('path', { key: 'fold', d: 'M3.63501 7.66614H12.3647', vectorEffect: 'non-scaling-stroke' }),
  );
}

/**
 * DSH 侧栏项目文件夹（`folder-open`）：展开态。DSH 这份素材是纯填充路径，
 * 所以这里不继承父级的 stroke，三个 path 各自填充。
 */
export function FolderOpenGlyph({ size = 16 } = {}) {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'none',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  },
    h('path', {
      key: 'front-soft',
      d: 'M2.55912 7.93683C2.67584 7.49906 3.0723 7.19446 3.52536 7.19446H13.6491C14.3061 7.19446 14.7846 7.81725 14.6153 8.45209L13.4411 12.856C13.3244 13.2938 12.9279 13.5984 12.4748 13.5984H2.35113C1.69411 13.5984 1.21562 12.9756 1.38489 12.3407L2.55912 7.93683Z',
      fill: 'currentColor',
      opacity: 0.16,
    }),
    h('path', {
      key: 'front',
      d: 'M13.6491 6.69446C14.6346 6.69453 15.3522 7.62895 15.0983 8.58118L13.9245 12.9845C13.7494 13.6412 13.1539 14.0988 12.4743 14.0988H2.35126C1.36574 14.0988 0.648153 13.1643 0.902044 12.212L2.07587 7.80774C2.25102 7.15128 2.84567 6.69455 3.52509 6.69446H13.6491ZM3.52509 7.69446C3.29865 7.69455 3.10004 7.84674 3.04169 8.06555L1.86786 12.4698C1.78345 12.7872 2.02285 13.0988 2.35126 13.0988H12.4743C12.7007 13.0988 12.8992 12.9463 12.9577 12.7277L14.1325 8.32336C14.2171 8.00598 13.9776 7.69453 13.6491 7.69446H3.52509Z',
      fill: 'currentColor',
    }),
    h('path', {
      key: 'back',
      d: 'M4.7666 1.90137C5.13227 1.90144 5.48571 2.03525 5.75977 2.27734L7.27246 3.61328C7.36379 3.69382 7.48174 3.73828 7.60352 3.73828H12.3994C13.2276 3.73841 13.8993 4.41005 13.8994 5.23828V6.7168C13.8183 6.70327 13.735 6.69436 13.6494 6.69434H12.8994V5.23828C12.8993 4.96233 12.6754 4.73841 12.3994 4.73828H7.60352C7.23781 4.73828 6.88446 4.60438 6.61035 4.3623L5.09766 3.02637C5.00636 2.94576 4.88838 2.90144 4.7666 2.90137H2.0498C1.77366 2.90137 1.5498 3.12523 1.5498 3.40137V9.78223L0.902344 12.2119C0.648452 13.1642 1.36604 14.0986 2.35156 14.0986H2.0498C1.2214 14.0986 0.549838 13.427 0.549805 12.5986V3.40137C0.549805 2.57294 1.22138 1.90137 2.0498 1.90137H4.7666Z',
      fill: 'currentColor',
    }),
  );
}

/** DSH 项目行悬停时替换文件夹的实心三角（`triangle-right-fill`）。 */
export function TriangleRightGlyph({ size = 14 } = {}) {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  }, h('path', {
    d: 'M5.5 4.5C5.5 4.40714 5.52586 4.31612 5.57467 4.23713C5.62349 4.15815 5.69334 4.09431 5.77639 4.05279C5.85945 4.01126 5.95242 3.99368 6.0449 4.00202C6.13738 4.01036 6.22572 4.04429 6.3 4.1L10.967 7.6C11.0291 7.64657 11.0795 7.70697 11.1142 7.77639C11.1489 7.84582 11.167 7.92238 11.167 8C11.167 8.07762 11.1489 8.15418 11.1142 8.22361C11.0795 8.29303 11.0291 8.35343 10.967 8.4L6.3 11.9C6.22572 11.9557 6.13738 11.9896 6.0449 11.998C5.95242 12.0063 5.85945 11.9887 5.77639 11.9472C5.69334 11.9057 5.62349 11.8419 5.57467 11.7629C5.52586 11.6839 5.5 11.5929 5.5 11.5V4.5Z',
    fill: 'currentColor',
  }));
}

export function ProjectGlyph({ size = 14, open = false } = {}) {
  return open ? FolderOpenGlyph({ size }) : FolderClosedGlyph({ size });
}

/** 会话树段头：新建项目（文件夹 + 加号，DSH 同款素材）。 */
export function FolderPlusGlyph({ size = 16 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M3.4 8.2a2 2 0 0 1 2-2h3.2l1.7 2h7.3a2 2 0 0 1 2 2v6.6a2 2 0 0 1-2 2H5.4a2 2 0 0 1-2-2V8.2Z', key: 'folder' }),
    h('path', { d: 'M12 12.1v4.2M9.9 14.2h4.2', key: 'plus' }),
  ]);
}

/** 会话树：未分类行（虚线框，表示没有项目归属）。 */
export function UncategorizedGlyph({ size = 14 } = {}) {
  return ToolGlyph({ size }, [
    h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 2.5, strokeDasharray: '3 2.6', key: 'frame' }),
  ]);
}

/** 会话树：agent 行。 */
export function AgentGlyph({ size = 14 } = {}) {
  return ToolGlyph({ size }, [
    h('circle', { cx: 12, cy: 8, r: 3.2, key: 'head' }),
    h('path', { d: 'M5.5 20a6.5 6.5 0 0 1 13 0', key: 'shoulders' }),
  ]);
}

/** 行尾「更多」菜单键；替代 `⋯` 字形。 */
export function MoreGlyph({ size = 14 } = {}) {
  return ToolGlyph({ size }, [
    h('circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none', key: 'left' }),
    h('circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none', key: 'mid' }),
    h('circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none', key: 'right' }),
  ]);
}

/** 右键菜单「重命名」图标：DSH `IconEditOutlineRegular` 原样路径（16 视框、1px 描边）。 */
export function RenameGlyph({ size = 14 } = {}) {
  return h('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    focusable: false,
    style: { display: 'block', flex: '0 0 auto' },
  },
    h('path', { d: 'M8.85596 2.19971H4.19971C3.09514 2.19971 2.19971 3.09514 2.19971 4.19971V11.8003C2.19971 12.9049 3.09514 13.8003 4.19971 13.8003H11.8003C12.9049 13.8003 13.8003 12.9049 13.8003 11.8003V7.89893', key: 'frame' }),
    h('path', { d: 'M7.7849 8.23878L13.888 2.13574', key: 'pen' }),
  );
}

export function PanelChevronGlyph({ size = 17 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M14 6 8 12l6 6', key: 'arrow' }),
    h('path', { d: 'M20 4v16', key: 'edge' }),
  ]);
}

function SparkleGlyph({ size = 15 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M12 3 13.4 8.6 19 10l-5.6 1.4L12 17l-1.4-5.6L5 10l5.6-1.4L12 3Z', key: 'big' }),
    h('path', { d: 'M5 16l.7 2.3L8 19l-2.3.7L5 22l-.7-2.3L2 19l2.3-.7L5 16Z', key: 'small' }),
  ]);
}

export function SendGlyph({ size = 14 } = {}) {
  return ToolGlyph({ size }, [
    h('path', { d: 'M10 14 21 3', key: 'top' }),
    h('path', { d: 'M21 3 14 21l-4-7-7-4 18-7Z', key: 'plane' }),
  ]);
}

export function LayoutGlyph({ mode = 'single', size = 15 } = {}) {
  if (mode === 'split-v') {
    return ToolGlyph({ size }, [
      h('rect', { x: 4, y: 4, width: 7, height: 16, rx: 1.5, key: 'left' }),
      h('rect', { x: 13, y: 4, width: 7, height: 16, rx: 1.5, key: 'right' }),
    ]);
  }
  if (mode === 'split-h') {
    return ToolGlyph({ size }, [
      h('rect', { x: 4, y: 4, width: 16, height: 7, rx: 1.5, key: 'top' }),
      h('rect', { x: 4, y: 13, width: 16, height: 7, rx: 1.5, key: 'bottom' }),
    ]);
  }
  return ToolGlyph({ size }, [
    h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 1.5, key: 'single' }),
  ]);
}
