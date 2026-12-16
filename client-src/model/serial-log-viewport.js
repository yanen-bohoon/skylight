// 串口视口的几何记账：滚到哪、裁行后补多少、行高多少、裁行 token 失没失效。
//
// 这段只做决策，不碰全局 DOM：行高与滚动位置通过构造时注入的函数测量，滚动位置
// 也通过注入的函数写回，所以能脱离浏览器单测。状态按会话一份（模型为每条会话记录
// 建一个），面板与 log-view 只上报/调用，不再各算一套。
import { LOG_ROW_HEIGHT } from '../lib/model-constants.js';
import { trimmedScrollTop } from '../lib/log-viewport.js';

/**
 * 「新行到达时钉不钉住尾部」的唯一判据。
 *
 * 面板贴尾、渲染画尾部窗口、串口视口贴尾三处必须同口径：关掉自动滚动只表示
 * 「别再把我拽到底部」，暂停表示「可见行不再增长」，两者都不等于用户上滚了。
 */
export function followsLogTail({ autoScroll, paused, follow } = {}) {
  return autoScroll !== false && paused !== true && follow !== false;
}

/** 默认量行高：行高是几何地基，主题/用户样式覆盖 CSS 时按真实 DOM 走。 */
export function measureLogRowHeight(element) {
  if (element === null || element === undefined || typeof element.querySelector !== 'function') return null;
  let row = null;
  try {
    // 只量单行行：折行行的高度是 n 行文本，拿它当“基准行高”会让下一次视口几何
    // 指数级放大（实测 27px → 2000px）。没有单行行可见时保留旧值。
    row = element.querySelector('.dsl-log-row[data-dsl-line][data-dsl-wrap-rows="1"]');
  } catch {
    return null;
  }
  if (row === null || typeof row.getBoundingClientRect !== 'function') return null;
  const height = row.getBoundingClientRect().height;
  return Number.isFinite(height) && height > 0 ? height : null;
}

/** 默认读滚动几何：一次性把写回要用的三个数读出来，便于测试替身整体替换。 */
export function readLogScrollState(element) {
  if (element === null || element === undefined) return { scrollTop: null, height: null, scrollHeight: null };
  return {
    scrollTop: Number.isFinite(element.scrollTop) ? element.scrollTop : null,
    height: Number.isFinite(element.clientHeight) ? element.clientHeight : null,
    scrollHeight: Number.isFinite(element.scrollHeight) ? element.scrollHeight : null,
  };
}

/** 默认写回：不是滚动容器（或还没有位置）时返回 false，让调用方留待重试。 */
export function writeLogScrollTop(element, top) {
  if (element === null || element === undefined || typeof element.scrollTop !== 'number') return false;
  if (!Number.isFinite(top)) return false;
  element.scrollTop = Math.max(0, top);
  return true;
}

export class SerialLogViewport {
  #scrollTop = 0;
  #viewportHeight = 0;
  #rowHeight = LOG_ROW_HEIGHT;
  // 折行视口：消息列能放多少字（0 = 还没量到，按单行裁切），以及平均行高
  // （裁行补偿用；折行后一条模型行可能占多行）。
  #columns = 0;
  // 折行文本自身的行高（12px/1.65 ≈ 19.8px）；0 = 还没量到，退回整行高。
  #lineHeight = 0;
  #averageRowHeight = LOG_ROW_HEIGHT;
  #follow = true;
  #trimToken = 0;
  // DOM 上已经反映的裁行 token：只有落后的才需要写回，平时的滚动事件不该被抢。
  #appliedTrimToken = 0;
  #measureRowHeight;
  #readScrollState;
  #writeScrollTop;

  constructor({ measureRowHeight, readScrollState, writeScrollTop } = {}) {
    this.#measureRowHeight = typeof measureRowHeight === 'function' ? measureRowHeight : measureLogRowHeight;
    this.#readScrollState = typeof readScrollState === 'function' ? readScrollState : readLogScrollState;
    this.#writeScrollTop = typeof writeScrollTop === 'function' ? writeScrollTop : writeLogScrollTop;
  }

  get scrollTop() {
    return this.#scrollTop;
  }

  get viewportHeight() {
    return this.#viewportHeight;
  }

  get rowHeight() {
    return this.#rowHeight;
  }

  /** 消息列一行的字符容量；0 表示还没量到（界面保持单行裁切）。 */
  get columns() {
    return this.#columns;
  }

  /** 折行文本的像素行高；0 表示还没量到。 */
  get lineHeight() {
    return this.#lineHeight;
  }

  get averageRowHeight() {
    return this.#averageRowHeight;
  }

  get trimToken() {
    return this.#trimToken;
  }

  get follow() {
    return this.#follow;
  }

  following({ autoScroll = true, paused = false } = {}) {
    return followsLogTail({ autoScroll, paused, follow: this.#follow });
  }

  /**
   * 界面上报几何：滚到哪、视口多高、行高多少、还在不在跟随。
   *
   * 行高按真实 DOM 复核（给了 element 就调注入的测量函数），只要和当前值有实质
   * 差异就采信——27.4px 这种分数行高必须保留，取整会让 `scrollTop ÷ 行高` 在
   * 500000px 处系统性偏 270 行。0.01px 死区用来挡浮点噪声。
   */
  report(view = {}) {
    if (view === null || typeof view !== 'object') return false;
    const scrollTop = Number.isFinite(view.scrollTop)
      ? Math.max(0, Math.round(view.scrollTop))
      : this.#scrollTop;
    const height = Number.isFinite(view.height)
      ? Math.max(0, Math.round(view.height))
      : this.#viewportHeight;
    const measured = this.#measure(view);
    const rowHeight = measured !== null && Math.abs(measured - this.#rowHeight) > 0.01
      ? Math.round(measured * 100) / 100
      : this.#rowHeight;
    const columns = Number.isFinite(view.columns) && view.columns > 0
      ? Math.floor(view.columns)
      : this.#columns;
    const lineHeight = Number.isFinite(view.lineHeight) && view.lineHeight > 0
      ? Math.round(view.lineHeight * 100) / 100
      : this.#lineHeight;
    // 折行后平均行高 = 内容总高 ÷ 模型行数；没有这份几何时退回实测行高。
    const metricsHeight = Number.isFinite(view.totalHeight) && view.totalHeight > 0
      && Number.isInteger(view.lineCount) && view.lineCount > 0
      ? Math.round((view.totalHeight / view.lineCount) * 100) / 100
      : null;
    const averageRowHeight = metricsHeight !== null && metricsHeight >= rowHeight
      ? metricsHeight
      : rowHeight;
    const following = view.following === undefined ? this.#follow : view.following === true;
    if (scrollTop === this.#scrollTop
      && height === this.#viewportHeight
      && rowHeight === this.#rowHeight
      && columns === this.#columns
      && lineHeight === this.#lineHeight
      && averageRowHeight === this.#averageRowHeight
      && following === this.#follow) return false;
    this.#scrollTop = scrollTop;
    this.#viewportHeight = height;
    this.#rowHeight = rowHeight;
    this.#columns = columns;
    this.#lineHeight = lineHeight;
    this.#averageRowHeight = averageRowHeight;
    this.#follow = following;
    return true;
  }

  #measure(view) {
    if (view.element !== null && view.element !== undefined) {
      try {
        const measured = this.#measureRowHeight(view.element);
        if (Number.isFinite(measured) && measured > 0) return measured;
      } catch {
        // 量不到就退回上报值/当前值，不能让一帧异常卡死滚动。
      }
    }
    return Number.isFinite(view.rowHeight) && view.rowHeight > 0 ? view.rowHeight : null;
  }

  /**
   * 环形缓冲从最老的开始丢 k 行：非跟随时把滚动位置一起往回挪。
   *
   * 视口按 `scrollTop ÷ 行高` 定位；前面少掉 k 行而位置不动，正在读的那一屏就会
   * 每帧上窜 k 行。跟随时位置由贴尾决定，不在这里补偿，但 token 照样递增——面板
   * 靠它知道 DOM 上的旧位置已作废。
   */
  noteTrimmed(dropped) {
    const rows = Number.isFinite(dropped) && dropped > 0 ? Math.floor(dropped) : 0;
    if (rows === 0) return false;
    if (this.#follow === false) {
      // 折行后每行不等高：按最近一次量到的平均行高补偿，比固定 27px 更接近。
      this.#scrollTop = trimmedScrollTop(this.#scrollTop, rows, this.#averageRowHeight);
    }
    this.#trimToken += 1;
    return true;
  }

  /** 快照整条替换了缓冲：旧位置可能落在线尾之外，夹回来，别被静默弹到底部。 */
  clampToBuffer(lineCount) {
    const count = Number.isFinite(lineCount) && lineCount > 0 ? Math.floor(lineCount) : 0;
    const max = Math.max(0, count * this.#averageRowHeight - this.#viewportHeight);
    const next = Math.min(this.#scrollTop, max);
    if (next === this.#scrollTop) return false;
    this.#scrollTop = next;
    return true;
  }

  /** 清空：位置回顶、恢复跟随。token 不复位——DOM 上的旧位置仍然作废不了。 */
  reset() {
    this.#scrollTop = 0;
    this.#follow = true;
  }

  /**
   * 裁行补偿写回：token 变了、用户又不在尾部时才写一次。
   *
   * 元素没挂载（后台 pane）时不消费 token，下一帧元素挂上来会重试。
   */
  writeBack(element) {
    if (element === null || element === undefined) return false;
    if (this.#trimToken === this.#appliedTrimToken) return false;
    if (this.#follow !== false) {
      this.#appliedTrimToken = this.#trimToken;
      return false;
    }
    if (!this.#writeScrollTop(element, this.#scrollTop)) return false;
    this.#appliedTrimToken = this.#trimToken;
    return true;
  }

  /**
   * 钉住尾部：跟随时把滚动条写到底。目标取内容末尾高度，浏览器会夹到最大位置，
   * 所以 CSS 行高没来得及实测时也不会停在一屏之前。
   */
  pinToTail(element, { autoScroll = true, paused = false } = {}) {
    if (!this.following({ autoScroll, paused })) return false;
    return this.#writeScrollTop(element, this.#readScrollState(element).scrollHeight);
  }

  /**
   * 面板每次提交后的两个动作：先补裁行写回，再按需贴尾。两者互斥——补偿只在
   * 上滚时发生，贴尾只在跟随时发生。
   */
  sync(element, { autoScroll = true, paused = false } = {}) {
    return {
      writtenBack: this.writeBack(element),
      pinned: this.pinToTail(element, { autoScroll, paused }),
    };
  }

  /**
   * 「跳到底部」：恢复跟随并写到底，再读回浏览器夹过后的真实位置。
   *
   * 读回是必要的：自动滚动关着时渲染按 scrollTop 画窗口，模型里的位置不更新就会
   * 画在旧窗口上；token 也一并消费，等待中的裁行补偿已经不需要了。
   */
  jumpToTail(element) {
    const changed = this.#follow !== true;
    this.#follow = true;
    const written = this.#writeScrollTop(element, this.#readScrollState(element).scrollHeight);
    if (written) {
      const state = this.#readScrollState(element);
      if (Number.isFinite(state.scrollTop)) this.#scrollTop = Math.max(0, Math.round(state.scrollTop));
      if (Number.isFinite(state.height)) this.#viewportHeight = Math.max(0, Math.round(state.height));
      this.#appliedTrimToken = this.#trimToken;
    }
    return changed || written;
  }
}
