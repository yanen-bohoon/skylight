// 视口渲染的纯计算：给行数、滚动几何与行高，算出「该画哪几行、上下各垫多高」。
//
// 这段只做算术，不碰 DOM：调用方负责占位块、提示条、滚动监听与写回。把它单独放
// 一处，是因为「画多少行」必须能脱离面板被测——缓冲 2 万行时成本还应该是一屏，
// 这条承诺只能靠在纯函数上量。

// 行高常量放在叶子模块 model-constants，避免 lib/snapshots 依赖本区的初始化顺序。
import { LOG_ROW_HEIGHT } from './model-constants.js';

/**
 * 可视区上下各多画几行。
 *
 * 滚动事件比浏览器的合成帧慢半拍：只画正好一屏，快速滚动时会露出还没画的新行
 * （一帧空白）。8 行约 216px，够盖住一次合成跳变，又不把成本拉回「按整块重建」
 * 的量级。
 */
export const LOG_OVERSCAN_ROWS = 8;

/**
 * 还没量过视口高度时按多少行画。
 *
 * 首帧（面板刚挂载、ResizeObserver 还没回调）没有 clientHeight 可用，只能先按
 * 一个偏大的屏幕估；估小了会先露一帧空白，估大了只多画几行。
 */
export const LOG_FALLBACK_VIEWPORT_ROWS = 32;

const EMPTY_VIEWPORT = Object.freeze({
  start: 0,
  end: 0,
  visibleStart: 0,
  visibleEnd: 0,
  padTop: 0,
  padBottom: 0,
  hiddenAbove: 0,
  hiddenBelow: 0,
});

/**
 * 一帧该画的行区间与占位高度。
 *
 * 窗口永远由**真实滚动位置**决定：`scrollTop` 变了，画的行就跟着变。这一点是硬
 * 约束——「自动滚动」关掉后浏览器不再贴住尾部，如果仍按「跟随」画尾部，视口就会
 * 落在没有节点的垫块上，整屏空白。
 *
 * `following` 只描述「新行到达时视图会不会被钉到底部」：面板在同一个 commit 里
 * 把 `scrollTop` 设成 `scrollHeight`，所以跟随状态下的窗口就是尾部窗口——它与
 * 「按钉住后的 scrollTop 算」是同一个结果，不是第二套定位。
 *
 * 返回的 `start`/`end` 含 overscan，`visibleStart`/`visibleEnd` 不含——提示条的
 * 计数要用后者，否则会多报 overscan 那几行。
 */
export function computeLogViewport(options = {}) {
  const rawCount = Number(options.lineCount);
  const lineCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  if (lineCount === 0) return EMPTY_VIEWPORT;
  // 行高保留小数：CSS 可能是 27.4px（主题/缩放/字体），DOM 行就按这个值排；
  // 取整会让「scrollTop ÷ 行高」系统性偏移（27.4 → 27 时 500000px 处差 270 行）。
  const rowHeight = Number.isFinite(options.rowHeight) && options.rowHeight > 0
    ? options.rowHeight
    : LOG_ROW_HEIGHT;
  const overscan = Number.isInteger(options.overscan) && options.overscan >= 0
    ? options.overscan
    : LOG_OVERSCAN_ROWS;
  const height = Number.isFinite(options.viewportHeight) && options.viewportHeight > 0
    ? options.viewportHeight
    : 0;

  // 换行后的可视日志：一行可能占多行高度。调用方给一份 prefix（长度 lineCount+1，
  // prefix[i] 是第 i 行顶部相对内容顶部的偏移）。没有就退回固定行高的老算法——
  // 历史浏览器/单测不需要为折行付任何代价。
  const prefix = options.linePrefix;
  if (prefix !== null && prefix !== undefined && typeof prefix.length === 'number' && prefix.length === lineCount + 1) {
    return computeWrappedViewport({
      lineCount,
      prefix,
      viewportHeight: height,
      overscan,
      following: options.following === true,
      scrollTop: Number.isFinite(options.scrollTop) && options.scrollTop > 0 ? options.scrollTop : 0,
      fallbackHeight: LOG_FALLBACK_VIEWPORT_ROWS * rowHeight,
    });
  }

  const visibleRows = height > 0
    ? Math.max(1, Math.ceil(height / rowHeight))
    : LOG_FALLBACK_VIEWPORT_ROWS;

  if (options.following === true) {
    const visibleEnd = lineCount;
    const visibleStart = Math.max(0, lineCount - visibleRows);
    const start = Math.max(0, visibleStart - overscan);
    return {
      start,
      end: lineCount,
      visibleStart,
      visibleEnd,
      padTop: start * rowHeight,
      padBottom: 0,
      hiddenAbove: visibleStart,
      hiddenBelow: 0,
    };
  }

  const scrollTop = Number.isFinite(options.scrollTop) && options.scrollTop > 0
    ? options.scrollTop
    : 0;
  const viewportHeight = height > 0 ? height : visibleRows * rowHeight;
  const visibleStart = Math.min(lineCount - 1, Math.floor(scrollTop / rowHeight));
  const visibleEnd = Math.min(
    lineCount,
    Math.max(visibleStart + 1, Math.ceil((scrollTop + viewportHeight) / rowHeight)),
  );
  const start = Math.max(0, visibleStart - overscan);
  const end = Math.min(lineCount, visibleEnd + overscan);
  return {
    start,
    end,
    visibleStart,
    visibleEnd,
    padTop: start * rowHeight,
    padBottom: (lineCount - end) * rowHeight,
    hiddenAbove: visibleStart,
    hiddenBelow: lineCount - visibleEnd,
  };
}

/** 第一条 prefix[i] >= target 的下标（prefix 单调递增）。 */
function lowerBound(prefix, target) {
  let low = 0;
  let high = prefix.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (prefix[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 第一条 prefix[i] > target 的下标（prefix 单调递增）。 */
function upperBound(prefix, target) {
  let low = 0;
  let high = prefix.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (prefix[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * 折行后的窗口：行高由 prefix 给出，占位高度也读同一份 prefix。
 *
 * `visibleStart` 是「视图顶部落在哪一行」，`visibleEnd` 是「视图底部之前已经开始了
 * 的那一行」的下一条。padding 必须用 prefix 而不是「行数 × 行高」，否则一条长行
 * 折成十几行时，滚动条位置与屏幕内容会整体错位。
 */
function computeWrappedViewport({ lineCount, prefix, viewportHeight, overscan, following, scrollTop, fallbackHeight }) {
  const total = prefix[lineCount];
  const height = viewportHeight > 0 ? viewportHeight : fallbackHeight;
  if (following === true) {
    const visibleStart = Math.min(lineCount - 1, Math.max(0, upperBound(prefix, Math.max(0, total - height)) - 1));
    const start = Math.max(0, visibleStart - overscan);
    return {
      start,
      end: lineCount,
      visibleStart,
      visibleEnd: lineCount,
      padTop: prefix[start],
      padBottom: 0,
      hiddenAbove: visibleStart,
      hiddenBelow: 0,
    };
  }
  const visibleStart = Math.min(lineCount - 1, Math.max(0, upperBound(prefix, scrollTop) - 1));
  const visibleEnd = Math.min(
    lineCount,
    Math.max(visibleStart + 1, lowerBound(prefix, scrollTop + height)),
  );
  const start = Math.max(0, visibleStart - overscan);
  const end = Math.min(lineCount, visibleEnd + overscan);
  return {
    start,
    end,
    visibleStart,
    visibleEnd,
    padTop: prefix[start],
    padBottom: total - prefix[end],
    hiddenAbove: visibleStart,
    hiddenBelow: lineCount - visibleEnd,
  };
}

/**
 * 环形缓冲从前方裁掉 k 行后，滚动位置该落在哪。
 *
 * 视口是按 `scrollTop ÷ 行高` 定位的：前面少掉 k 行而滚动位置不动，读者正在看的
 * 那一屏就会每帧上窜 k 行（900 行/s 时肉眼可见地飞）。旧实现靠「锚点行始终是画
 * 出来的第一行」天然免疫，视口方案必须显式把位置一起往回挪。
 */
export function trimmedScrollTop(scrollTop, dropped, rowHeight = LOG_ROW_HEIGHT) {
  const rows = Number.isFinite(dropped) && dropped > 0 ? Math.floor(dropped) : 0;
  if (rows === 0) return Math.max(0, Number(scrollTop) || 0);
  const step = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : LOG_ROW_HEIGHT;
  return Math.max(0, (Number(scrollTop) || 0) - rows * step);
}

/**
 * 日志消息列的折行几何：一行能放多少个等宽字符，以及一条折行文本的像素行高。
 *
 * 列宽拿一行真实的消息单元格宽度，用同字体的 canvas 量单字符宽；行高读计算样式
 * （`.dsl-log` 是 12px/1.65，折行文本每多一行只多 19.8px，不是整行 27px）。
 * 量不到（还没画行、没有 document）返回 null，调用方保留旧值。
 *
 * @param {object} element `.dsl-log` 滚动容器
 * @returns {{ columns: number, lineHeight: number | null } | null}
 */
export function measureLogMessageMetrics(element) {
  if (element === null || element === undefined || typeof element.querySelector !== 'function') return null;
  let cell = null;
  try {
    cell = element.querySelector('.dsl-log-row .dsl-log-msg');
  } catch {
    return null;
  }
  if (cell === null || typeof cell.getBoundingClientRect !== 'function') return null;
  const width = typeof cell.clientWidth === 'number' && cell.clientWidth > 0
    ? cell.clientWidth
    : cell.getBoundingClientRect().width;
  if (!(width > 0)) return null;
  const doc = element.ownerDocument ?? (typeof document === 'undefined' ? null : document);
  if (doc === null || typeof doc.createElement !== 'function') return null;
  const view = doc.defaultView ?? (typeof window === 'undefined' ? null : window);
  const style = view !== null && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(cell) : null;
  // 用 canvas 量字宽：不往 DOM 插探针（UI 架构守卫禁止那类挂载），也不触发布局。
  const canvas = doc.createElement('canvas');
  const context = canvas !== null && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  if (context === null || typeof context.measureText !== 'function') return null;
  context.font = style?.font || '12px monospace';
  const charWidth = context.measureText('0000000000').width / 10;
  if (!(charWidth > 0)) return null;
  const lineHeight = style !== null ? Number.parseFloat(style.lineHeight) : Number.NaN;
  return {
    columns: Math.max(1, Math.floor(width / charWidth)),
    lineHeight: Number.isFinite(lineHeight) && lineHeight > 0 ? Math.round(lineHeight * 100) / 100 : null,
  };
}
