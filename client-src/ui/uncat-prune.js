// U30 P7 未分类清理（清空日志与归档，不关会话）：控制器 + 弹层渲染。
//
// 只走一条路：接缝的 `rpc` 发 `logs.prune`，统计与执行共用同一个动作——统计是
// `dryRun:true` 的那次（只计数不删，§4.4 E）；执行**永不带 dryRun**，参数只有
// `{projectKey:'uncategorized'}`（v4-D：本动作没有任何一条路径能清全部项目）。
//
// pending 不自己造状态机：U31 的通用乐观引擎已经把单飞、10s 恢复信号、E15 清 pending
// 定了，这里只做三件事：
//   1. dryRun 统计 → 弹层正文（N 个会话 / 共 X MB）与空态判据；
//   2. 点 [清空] → `logs.prune` 发出去，回执/E15/超时三个出口里先到者收尾：成功关弹层 +
//      toast「已清空未分类」，并经 `options.onPruned` 通知装配处刷新归档索引（owner 裁定
//      U30 N1：树徽标就是会话数，清空日志/归档不改变它；弹层统计在清理中乐观归零、失败/
//      超时恢复，归档列表同理由 `onPruneStart`/`onPruneRestore` 本地清空/恢复）；失败/超时
//      恢复弹层态 + toast「清空失败」；部分失败保留成功部分、错误条列出失败目录数；
//   3. ⋯ 菜单（清空日志与归档 / 打开归档）与 4s toast 的渲染。
//
// 契约钉子（改任何一条都要先改 U-standalone-host-tech-spec，§9.2）：
// - §4.4 E `logs.prune`：作用域永不为 global；root token 缺省 `projectKey` = `uncategorized`；
//   返回 `prune()` summary 原样（无 `projects`/`failed` 字段，M9/N15）。
// - §4.5 E15 `logs.pruned {projectKey, deleted, evicted, freedBytes, errors, failed}`：
//   `failed === errors.length`（N12）；与回执先到者清 pending，后到者幂等覆盖。
// - UI §4.8/§9.2：清空未分类 10s 无回执 → 计数与列表恢复 + toast；统计失败弹层保持
//   「统计失败」+ [重试]；无内容「没有可清理的内容」+ [清空] 禁用；清理中「正在清空…」。
// - G7（§4.4 E 脚注）：清理只删已收尾会话目录，**绝不关运行中的会话**——树行不动。
import { ACTION_NAMES } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';
import { formatMessage, translateZh, zh } from '../lib/i18n.js';
import {
  OPTIMISTIC_OP,
  OPTIMISTIC_PROJECT_KEY,
  OPTIMISTIC_SIGNAL,
  OPTIMISTIC_TIMEOUTS_MS,
  OptimisticOps,
} from '../model/optimistic-ops.js';
import { formatByteSize } from './sheets.js';

/** 动作名只从冻结族表里取（G4）：按族内后缀挑，不写第 40 个字面量定义点。 */
export const UNCAT_PRUNE_ACTION = (() => {
  const name = (ACTION_NAMES.LOGS ?? []).find((entry) => entry.endsWith('.prune'));
  if (name === undefined) throw new Error('uncat-prune: the frozen table (§4.4 E) has no logs prune action');
  return name;
})();

/** UI §9.2：清空未分类 10s 无回执 → 恢复计数与列表。数字只从引擎的超时表取。 */
export const UNCAT_PRUNE_TIMEOUT_MS = OPTIMISTIC_TIMEOUTS_MS.prune;
/** toast 停留时间：与关闭/改名失败 toast 同一档 4s。 */
export const UNCAT_PRUNE_TOAST_MS = 4_000;

/** UI §4.8 / §6 的固定文案，逐条照抄规格，不在这里另造说法（zh 兼容默认值）。 */
export const UNCAT_PRUNE_TEXT = Object.freeze({
  menuPrune: zh.uncatMenuPrune,
  menuOpenArchive: zh.uncatMenuOpenArchive,
  menuEmptyTooltip: zh.uncatMenuEmptyTooltip,
  menuHostNotRunning: zh.uncatMenuHostNotRunning,
  title: zh.uncatTitle,
  loading: zh.uncatLoading,
  statsError: zh.uncatStatsError,
  empty: zh.uncatEmpty,
  cancel: zh.cancel,
  confirm: zh.uncatConfirm,
  pruning: zh.uncatPruning,
  retry: zh.retry,
  failed: zh.uncatFailed,
  successToast: zh.uncatSuccessToast,
  /** 弹层正文（UI §4.8）：N 与 X 来自 dryRun 统计；后半句点明不关会话。 */
  body(sessions, size) {
    return formatMessage(zh.uncatBody, { sessions, size });
  },
  /** 部分失败（S.err.purgePartial）：保留成功部分，错误条列出失败目录数。 */
  partial(done, failed) {
    return formatMessage(zh.uncatPartial, { done, failed });
  },
});

/** 回执/E15 都可能带错误对象：统一成 `{code, message}`，缺的给空串。 */
function errorOf(error) {
  if (error === null || typeof error !== 'object') return null;
  return Object.freeze({
    code: textValue(error.code),
    message: typeof error.message === 'string' ? error.message : '',
  });
}

function rpcFailureOf(error) {
  return Object.freeze({
    code: 'connection/rpc-failed',
    message: error instanceof Error ? error.message : String(error),
  });
}

/**
 * 未分类清理控制器：一棵树一个，包着 U31 的 `OptimisticOps`。
 *
 * 快照字段：
 * - `menuOpen` / `open`：⋯ 菜单与 P7 弹层的可见性；
 * - `status`：`idle|loading|ready|empty|stats-error|pruning|failed|partial`（UI §4.8 状态表）；
 * - `stats`：dryRun 统计 `{sessions, bytes}`（弹层正文用；owner 裁定 U30 N1：清理中乐观
 *   归零、失败/超时恢复；树徽标仍读会话数，不读清理统计）；
 * - `error` / `done` / `failedDirs`：失败原因与部分失败计数；
 * - `toasts`：4s toast（成功「已清空未分类」/ 失败「清空失败」/ 部分失败列计数）。
 *
 * `options.onPruned`：一轮清理成功收尾（回执或 E15 先到者，含部分失败——盘上确实删了
 * 东西）时调一次；装配处用它刷新 P9 归档索引（`logModel.refreshLogArchive()`）。
 * 回执与 E15 都汇进 `finishPrune`，先到者定格轮次，所以一轮恰好一次；回调抛异常不影响
 * 收尾（结算与 toast 先落地）。
 *
 * 计时器走注入（`options.timers`），测试推进假表，绝不真等 10 秒。
 */
export function createUncatPruneController(connection, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const t = typeof options.t === 'function' ? options.t : translateZh;
  const schedule = options.timers ?? {
    set: (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => clearTimeout(handle),
  };
  const onPruned = typeof options.onPruned === 'function' ? options.onPruned : null;
  // owner 裁定（U30 N1）：清空开始时把弹层统计乐观归零、归档列表本地清掉；
  // 失败/超时恢复（成功由 `onPruned` 刷新真值后由装配处 end）。
  const onPruneStart = typeof options.onPruneStart === 'function' ? options.onPruneStart : null;
  const onPruneRestore = typeof options.onPruneRestore === 'function' ? options.onPruneRestore : null;
  const ops = new OptimisticOps({ now, timers: schedule, bootId: 'uncat-prune' });
  const listeners = new Set();
  const toastTimers = new Map();
  let toastSeq = 0;
  let statsSeq = 0;
  // prune 的轮次守卫：E15 与回执先到者收尾（`finalRound`），后到者只做幂等覆盖；
  // 10s 超时也定格本轮——恢复之后迟到的事实不许再把界面拽回「已清空」。
  let round = 0;
  let finalRound = 0;
  /** 本轮清理前的统计：失败/超时恢复弹层正文用（成功则不需要）。 */
  let statsBefore = null;

  const snapshot = {
    menuOpen: false,
    open: false,
    status: 'idle',
    stats: null,
    error: null,
    done: 0,
    failedDirs: 0,
    toasts: Object.freeze([]),
  };

  const publish = (patch) => {
    Object.assign(snapshot, patch);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const toast = (text) => {
    toastSeq += 1;
    const toastId = `uncat-prune-${toastSeq}`;
    publish({ toasts: Object.freeze([...snapshot.toasts, Object.freeze({ id: toastId, text })]) });
    const handle = schedule.set(() => {
      toastTimers.delete(toastId);
      publish({ toasts: Object.freeze(snapshot.toasts.filter((item) => item.id !== toastId)) });
    }, UNCAT_PRUNE_TOAST_MS);
    toastTimers.set(toastId, handle);
  };

  /** dryRun 统计（§4.4 E）：只计数不删；`deleted` 为 0 就是「没有可清理的内容」。 */
  const loadStats = async () => {
    const token = ++statsSeq;
    let result;
    try {
      result = await connection.rpc(UNCAT_PRUNE_ACTION, { projectKey: OPTIMISTIC_PROJECT_KEY, dryRun: true });
    } catch (error) {
      result = { ok: false, error: rpcFailureOf(error) };
    }
    // 弹层已关或已被更新的一次统计顶掉：这份迟到的回答不落地。
    if (token !== statsSeq || !snapshot.open) return;
    if (result !== null && typeof result === 'object' && result.ok === true) {
      const value = result.value !== null && typeof result.value === 'object' ? result.value : {};
      const sessions = Number.isInteger(value.deleted) ? value.deleted : 0;
      const bytes = Number.isFinite(value.freedBytes) ? value.freedBytes : 0;
      const stats = Object.freeze({ sessions, bytes });
      if (sessions <= 0) {
        publish({ status: 'empty', stats, error: null });
        return;
      }
      publish({ status: 'ready', stats, error: null, failedDirs: 0, done: 0 });
      return;
    }
    publish({ status: 'stats-error', error: errorOf(result?.error) ?? { code: '', message: '' } });
  };

  /**
   * 一轮清理的收尾（回执与 E15 共用）。成功 → 关弹层 + toast + `onPruned` 通知装配处
   * 刷新归档索引（owner 裁定 U30 N1；部分失败也删了东西，同样通知）；失败 → 恢复弹层态。
   */
  const notifyPruned = () => {
    if (onPruned === null) return;
    try {
      onPruned();
    } catch {
      // 通知失败不拦收尾：结算与 toast 已经落地，刷新归档的下一次打开也会重读。
    }
  };

  /** 失败/超时恢复乐观面：弹层统计还原、归档列表还原（成功走 `notifyPruned` 的真值刷新）。 */
  const notifyRestore = () => {
    statsBefore = null;
    if (onPruneRestore === null) return;
    try {
      onPruneRestore();
    } catch {
      // 同 notifyPruned：恢复通知失败不拦收尾。
    }
  };

  const finishPrune = (token, outcome) => {
    if (token !== round || finalRound === token) return;
    finalRound = token;
    if (outcome !== null && typeof outcome === 'object' && outcome.ok === true) {
      const value = outcome.value !== null && typeof outcome.value === 'object' ? outcome.value : {};
      const failedDirs = Array.isArray(value.errors) ? value.errors.length : 0;
      const done = Number.isInteger(value.deleted) ? value.deleted : 0;
      if (failedDirs > 0) {
        // 部分失败（S.err.purgePartial）：成功删掉的不回滚，只报失败的那部分。
        // owner 裁定（U30 N1）：统计与归档列表恢复（失败的部分还留在盘上）。
        publish({ status: 'partial', failedDirs, done, ...(statsBefore !== null ? { stats: statsBefore } : {}) });
        toast(t('uncatPartial', { done, failed: failedDirs }));
        notifyPruned();
        notifyRestore();
        return;
      }
      publish({ open: false, status: 'idle', error: null, failedDirs: 0, done: 0 });
      toast(t('uncatSuccessToast'));
      notifyPruned();
      return;
    }
    // 失败：弹层态恢复（§9.2 失败回滚）+ toast「清空失败」+ 弹层 danger 错误条。
    publish({ status: 'failed', error: errorOf(outcome?.error) ?? { code: '', message: '' }, ...(statsBefore !== null ? { stats: statsBefore } : {}) });
    toast(t('uncatFailed'));
    notifyRestore();
  };

  // 10s 恢复信号（引擎已把这轮 resolve 掉）：弹层态恢复 + toast；本轮定格，
  // 迟到的回执/E15 不再改界面。
  ops.watch((signal) => {
    if (signal.code !== OPTIMISTIC_SIGNAL.PRUNE_RESTORE.code) return;
    if (finalRound === round) return;
    finalRound = round;
    // owner 裁定（U30 N1）：10s 没回执 → 统计与归档列表恢复（乐观面只活到信号为止）。
    publish({ status: snapshot.open ? 'ready' : snapshot.status, ...(statsBefore !== null ? { stats: statsBefore } : {}) });
    toast(t('uncatFailed'));
    notifyRestore();
  });

  const controller = {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,

    /** 未分类行 ⋯：开/关菜单。 */
    toggleMenu() {
      publish({ menuOpen: !snapshot.menuOpen });
    },
    closeMenu() {
      if (snapshot.menuOpen) publish({ menuOpen: false });
    },

    /** ⋯「清空日志与归档」：开弹层并读 dryRun 统计（UI §4.8 入口）。 */
    openConfirm() {
      if (connection === null || typeof connection !== 'object' || typeof connection.rpc !== 'function') {
        throw new TypeError('createUncatPruneController needs the renderer-to-host connection seam');
      }
      if (snapshot.open && (snapshot.status === 'loading' || snapshot.status === 'pruning')) return;
      publish({ open: true, menuOpen: false, status: 'loading', error: null, failedDirs: 0, done: 0 });
      return loadStats();
    },

    /** [取消] / Esc / 点遮罩：只关弹层；在飞的那轮交给回执/E15/超时对账（单一对账源）。 */
    close() {
      if (!snapshot.open) return;
      publish({ open: false, menuOpen: false });
    },

    /** [清空]：执行 `logs.prune {projectKey:'uncategorized'}`，单飞由引擎挡。 */
    async prune() {
      if (!snapshot.open) return;
      if (snapshot.status !== 'ready' && snapshot.status !== 'failed' && snapshot.status !== 'partial') return;
      if (connection === null || typeof connection !== 'object' || typeof connection.rpc !== 'function') {
        throw new TypeError('createUncatPruneController needs the renderer-to-host connection seam');
      }
      const began = ops.begin(OPTIMISTIC_OP.PRUNE, { action: UNCAT_PRUNE_ACTION, projectKey: OPTIMISTIC_PROJECT_KEY });
      if (began.ok !== true) return;
      const token = ++round;
      // 状态先行（§9.2「清空未分类」）：弹层进「正在清空…」；owner 裁定（U30 N1）：
      // 弹层统计先归零（乐观），归档列表本地清掉，失败/超时再恢复；树徽标是会话数，全程不动。
      statsBefore = snapshot.stats;
      publish({ status: 'pruning', error: null, failedDirs: 0, done: 0, stats: Object.freeze({ sessions: 0, bytes: 0 }) });
      if (onPruneStart !== null) {
        try {
          onPruneStart();
        } catch {
          // 乐观面挂不上不影响清理本身（结算仍会走回执/E15/超时）。
        }
      }
      let result;
      try {
        result = await connection.rpc(UNCAT_PRUNE_ACTION, { projectKey: OPTIMISTIC_PROJECT_KEY });
      } catch (error) {
        result = { ok: false, error: rpcFailureOf(error) };
      }
      // 引擎记账：回执先到就清（10s 计时器一起撤）；E15 先清过也只做幂等覆盖。
      ops.settle(began.op.opId, result);
      finishPrune(token, result);
    },

    /** 失败后的 [重试]：统计失败重读统计；清理失败/部分失败再清一次（fresh round）。 */
    retry() {
      if (snapshot.status === 'stats-error') {
        publish({ status: 'loading', error: null });
        return loadStats();
      }
      if (snapshot.status === 'failed' || snapshot.status === 'partial') {
        return controller.prune();
      }
      return undefined;
    },

    /**
     * 主机事件帧（E15）：先到者清 pending 并按事件数据收尾；后到的回执幂等覆盖。
     * 返回 true 表示快照变了，调用方重画一次。
     */
    event(frame) {
      const { cleared } = ops.observe(frame);
      if (cleared.length === 0) return false;
      let changed = false;
      for (const op of cleared) {
        if (op.kind !== OPTIMISTIC_OP.PRUNE) continue;
        const data = frame !== null && typeof frame === 'object' && frame.data !== null && typeof frame.data === 'object'
          ? frame.data
          : {};
        const errors = Array.isArray(data.errors) ? data.errors : [];
        finishPrune(round, {
          ok: true,
          value: {
            deleted: Number.isInteger(data.deleted) ? data.deleted : 0,
            errors,
          },
        });
        changed = true;
      }
      return changed;
    },

    dismissToast(toastId) {
      if (textValue(toastId) === '') return;
      const handle = toastTimers.get(toastId);
      if (handle !== undefined) schedule.clear(handle);
      toastTimers.delete(toastId);
      publish({ toasts: Object.freeze(snapshot.toasts.filter((item) => item.id !== toastId)) });
    },

    /** 与主机断开时全部清掉（pending、菜单、弹层与 toast 一起）。 */
    reset() {
      ops.reset();
      for (const handle of toastTimers.values()) schedule.clear(handle);
      toastTimers.clear();
      publish({
        menuOpen: false,
        open: false,
        status: 'idle',
        stats: null,
        error: null,
        done: 0,
        failedDirs: 0,
        toasts: Object.freeze([]),
      });
    },

    dispose() {
      ops.reset();
      for (const handle of toastTimers.values()) schedule.clear(handle);
      toastTimers.clear();
      listeners.clear();
    },
  };

  return controller;
}

// ---------------------------------------------------------------------------
// 渲染：⋯ 菜单 / P7 弹层 / toast（`h` 由装配处注入）
// ---------------------------------------------------------------------------

const UNCAT_PRUNE_STYLE = Object.freeze({
  menu: {
    display: 'flex',
    flexDirection: 'column',
    margin: '0 8px 2px',
    padding: '4px',
    borderRadius: '8px',
    background: 'var(--sh-bg-2)',
    border: '.5px solid var(--sh-border-2)',
  },
  menuItem: {
    display: 'flex',
    alignItems: 'center',
    padding: '5px 10px',
    border: 'none',
    borderRadius: '6px',
    background: 'transparent',
    color: 'var(--sh-text-1)',
    font: 'var(--sh-font-12)',
    textAlign: 'left',
    cursor: 'pointer',
    width: '100%',
  },
  menuItemDisabled: { color: 'var(--sh-text-3)', cursor: 'not-allowed' },
  overlay: {
    position: 'fixed',
    inset: '0',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'rgba(0,0,0,.48)',
    // U36 K2：P7 从侧栏（树槽）里画出来。fixed 本身是视口定位，但它没有 z-index 时
    // 只在侧栏的绘制顺序里——后面的 `.sh-content`（position:relative）会盖住整块遮罩，
    // 卡片中央落在内容区下面。抬到 dialog 层（§7.4 z 阶梯）就覆盖整窗。
    zIndex: 'var(--sh-z-dialog, 30)',
  },
  card: {
    width: '400px',
    display: 'flex',
    flexDirection: 'column',
    background: 'var(--sh-bg-1)',
    color: 'var(--sh-text-1)',
    border: '.5px solid var(--sh-border-2)',
    // UI §10 硬检查②：弹层卡片一律 --sh-radius-5（16）。
    borderRadius: 'var(--sh-radius-5)',
    font: 'var(--sh-font-13)',
  },
  head: { padding: '14px 16px 10px', font: 'var(--sh-font-14-strong)' },
  body: { padding: '0 16px 12px', color: 'var(--sh-text-2)', font: 'var(--sh-font-12)' },
  danger: {
    margin: '8px 16px 0',
    padding: '8px 10px',
    borderRadius: '6px',
    background: 'rgba(224,74,74,.12)',
    border: '.5px solid var(--sh-danger)',
    color: 'var(--sh-danger)',
    font: 'var(--sh-font-12)',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  dangerRetry: {
    border: 'none',
    background: 'transparent',
    color: 'var(--sh-danger)',
    cursor: 'pointer',
    font: 'inherit',
    padding: '0',
  },
  foot: {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: '8px',
    padding: '12px 16px',
    borderTop: '.5px solid var(--sh-border-1)',
  },
  button: {
    padding: '5px 14px',
    borderRadius: '6px',
    border: '.5px solid var(--sh-border-2)',
    background: 'var(--sh-bg-2)',
    color: 'var(--sh-text-1)',
    cursor: 'pointer',
    font: 'var(--sh-font-12)',
  },
  buttonDanger: {
    background: 'var(--sh-danger)',
    borderColor: 'var(--sh-danger)',
    color: '#FFFFFF',
  },
  buttonDisabled: { opacity: '.5', cursor: 'not-allowed' },
  pill: {
    flex: '0 0 auto',
    padding: '0 6px',
    borderRadius: '999px',
    background: 'var(--sh-bg-3)',
    color: 'var(--sh-text-2)',
    font: 'var(--sh-font-11)',
  },
  toasts: {
    position: 'fixed',
    left: '50%',
    bottom: '16px',
    transform: 'translateX(-50%)',
    zIndex: '40',
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    alignItems: 'center',
    pointerEvents: 'none',
  },
  toast: {
    width: '420px',
    maxWidth: 'calc(100vw - 32px)',
    padding: '8px 12px',
    borderRadius: '8px',
    background: 'var(--sh-bg-2)',
    color: 'var(--sh-text-1)',
    boxShadow: 'var(--sh-shadow-3)',
    font: 'var(--sh-font-12)',
    pointerEvents: 'auto',
  },
});

/**
 * 未分类行 ⋯ 的下拉菜单（UI §2 树 ⋯ 菜单）：「清空日志与归档」+「打开归档」。
 *
 * 第一项在「未分类无会话且无归档」时禁用并给 tooltip「没有可清理的内容」；主机非
 * running 时两项都禁用（UI §8 P7 行「无权限 / 不可用」列）。
 */
export function renderUncatMenu(h, { canPrune = false, hostRunning = true, onPrune, onOpenArchive, t = translateZh }) {
  const translate = typeof t === 'function' ? t : translateZh;
  const pruneDisabled = !hostRunning || !canPrune;
  const archiveDisabled = !hostRunning;
  return h('div', {
    key: 'sh-uncat-menu',
    className: 'sh-uncat-menu',
    'data-sh-uncat-menu': 'true',
    style: UNCAT_PRUNE_STYLE.menu,
  },
    h('button', {
      key: 'prune',
      type: 'button',
      className: 'sh-uncat-menu-item',
      'data-sh-uncat-menu-item': 'prune',
      disabled: pruneDisabled,
      title: !hostRunning ? translate('uncatMenuHostNotRunning') : (canPrune ? undefined : translate('uncatMenuEmptyTooltip')),
      style: { ...UNCAT_PRUNE_STYLE.menuItem, ...(pruneDisabled ? UNCAT_PRUNE_STYLE.menuItemDisabled : {}) },
      onClick: () => {
        if (pruneDisabled) return;
        if (typeof onPrune === 'function') onPrune();
      },
    }, translate('uncatMenuPrune')),
    h('button', {
      key: 'archive',
      type: 'button',
      className: 'sh-uncat-menu-item',
      'data-sh-uncat-menu-item': 'archive',
      disabled: archiveDisabled,
      title: hostRunning ? undefined : translate('uncatMenuHostNotRunning'),
      style: { ...UNCAT_PRUNE_STYLE.menuItem, ...(archiveDisabled ? UNCAT_PRUNE_STYLE.menuItemDisabled : {}) },
      onClick: () => {
        if (archiveDisabled) return;
        if (typeof onOpenArchive === 'function') onOpenArchive();
      },
    }, translate('uncatMenuOpenArchive')));
}

/**
 * P7 弹层（UI §4.8，400px）。六个状态：统计加载中 / 默认 / 无内容 / 清理中 /
 * 失败（danger 错误条：码 + 消息 + 失败目录数 + [重试]）/ 部分失败（错误条列失败目录数）。
 *
 * `handlers`：`onCancel` / `onPrune` / `onRetry` / `onDismissToast`。
 */
export function renderUncatPruneSheet(h, snapshot, handlers = {}) {
  if (snapshot === null || typeof snapshot !== 'object' || snapshot.open !== true) return null;
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const onCancel = typeof handlers.onCancel === 'function' ? handlers.onCancel : null;
  const onPrune = typeof handlers.onPrune === 'function' ? handlers.onPrune : null;
  const onRetry = typeof handlers.onRetry === 'function' ? handlers.onRetry : null;
  const status = snapshot.status;
  const stats = snapshot.stats ?? { sessions: 0, bytes: 0 };
  const pruning = status === 'pruning';
  const confirmDisabled = status !== 'ready';
  const error = snapshot.error ?? null;

  const bodyText = status === 'loading'
    ? t('uncatLoading')
    : status === 'empty'
      ? t('uncatEmpty')
      // 统计失败正文只显示「统计失败」（U30 N2）：零计数是从未取到统计，
      // 不是「真的没有可删的内容」，不许落回「将删除 0 个会话…」那句话。
      : status === 'stats-error'
        ? t('uncatStatsError')
        // owner 裁定（U30 N1）：清理中统计先归零（乐观），失败/超时恢复；成功直接关弹层。
        : t('uncatBody', { sessions: stats.sessions, size: formatByteSize(stats.bytes) });

  // 错误条三态：统计失败 / 清理失败（码 + 消息）/ 部分失败（成功数 + 失败目录数）。
  let errorBar = null;
  if (status === 'stats-error') {
    errorBar = h('div', {
      key: 'error',
      className: 'sh-uncat-error',
      'data-sh-uncat-error': 'stats',
      style: UNCAT_PRUNE_STYLE.danger,
    },
      h('span', { key: 'text' }, `${t('uncatStatsError')}${error !== null && error.message !== '' ? ` · ${error.message}` : ''}`),
      onRetry !== null ? h('button', {
        key: 'retry',
        type: 'button',
        'data-sh-uncat-retry': 'stats',
        style: UNCAT_PRUNE_STYLE.dangerRetry,
        onClick: () => onRetry(),
      }, t('retry')) : null);
  } else if (status === 'failed') {
    const reason = error === null ? '' : [error.code, error.message].filter((part) => part !== '').join(' · ');
    errorBar = h('div', {
      key: 'error',
      className: 'sh-uncat-error',
      'data-sh-uncat-error': 'failed',
      style: UNCAT_PRUNE_STYLE.danger,
    },
      h('span', { key: 'text' }, reason === '' ? t('uncatFailed') : `${t('uncatFailed')} · ${reason}`),
      onRetry !== null ? h('button', {
        key: 'retry',
        type: 'button',
        'data-sh-uncat-retry': 'prune',
        style: UNCAT_PRUNE_STYLE.dangerRetry,
        onClick: () => onRetry(),
      }, t('retry')) : null);
  } else if (status === 'partial') {
    errorBar = h('div', {
      key: 'error',
      className: 'sh-uncat-error',
      'data-sh-uncat-error': 'partial',
      style: UNCAT_PRUNE_STYLE.danger,
    },
      h('span', { key: 'text' }, t('uncatPartial', { done: snapshot.done, failed: snapshot.failedDirs })),
      onRetry !== null ? h('button', {
        key: 'retry',
        type: 'button',
        'data-sh-uncat-retry': 'prune',
        style: UNCAT_PRUNE_STYLE.dangerRetry,
        onClick: () => onRetry(),
      }, t('retry')) : null);
  }

  return h('div', {
    key: 'sh-uncat-prune-overlay',
    className: 'sh-uncat-prune-overlay',
    'data-sh-uncat-prune-overlay': 'true',
    style: UNCAT_PRUNE_STYLE.overlay,
    onClick: () => {
      // 清理中点遮罩不关弹层（U30 N4）：与 [取消] 禁用同口径——回执/超时仍会结算。
      if (pruning) return;
      if (onCancel !== null) onCancel();
    },
  },
    h('div', {
      key: 'card',
      className: 'sh-uncat-prune',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('uncatTitle'),
      'data-sh-uncat-prune': status,
      style: UNCAT_PRUNE_STYLE.card,
      onClick: (event) => {
        // 点遮罩 = 取消；点卡片本身不冒泡成取消。
        if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation();
      },
    },
      h('div', { key: 'head', className: 'sh-uncat-prune-head', style: UNCAT_PRUNE_STYLE.head }, t('uncatTitle')),
      h('div', {
        key: 'body',
        className: 'sh-uncat-prune-body',
        'data-sh-uncat-body': status,
        style: UNCAT_PRUNE_STYLE.body,
      },
        h('span', { key: 'text' }, bodyText),
        // 清理中 pill（UI §9.1 三件套之一）：「正在清空…」。
        pruning ? h('span', {
          key: 'pill',
          className: 'sh-uncat-pruning-pill',
          'data-sh-uncat-pruning': 'true',
          style: UNCAT_PRUNE_STYLE.pill,
        }, t('uncatPruning')) : null),
      errorBar,
      h('div', { key: 'foot', className: 'sh-uncat-prune-foot', style: UNCAT_PRUNE_STYLE.foot },
        h('button', {
          key: 'cancel',
          type: 'button',
          className: 'sh-btn',
          'data-sh-uncat-cancel': 'true',
          disabled: pruning,
          style: { ...UNCAT_PRUNE_STYLE.button, ...(pruning ? UNCAT_PRUNE_STYLE.buttonDisabled : {}) },
          onClick: () => {
            if (onCancel !== null) onCancel();
          },
        }, t('cancel')),
        h('button', {
          key: 'confirm',
          type: 'button',
          className: 'sh-btn sh-uncat-confirm',
          'data-sh-uncat-confirm': 'true',
          // 无内容/统计未到/清理中都不能再点（UI §4.8 状态表）；失败/部分失败的重试走错误条。
          disabled: confirmDisabled,
          style: {
            ...UNCAT_PRUNE_STYLE.button,
            ...UNCAT_PRUNE_STYLE.buttonDanger,
            ...(confirmDisabled ? UNCAT_PRUNE_STYLE.buttonDisabled : {}),
          },
          onClick: () => {
            if (confirmDisabled || onPrune === null) return;
            onPrune();
          },
        }, pruning ? t('uncatPruning') : t('uncatConfirm')))));
}

/** 4s toast（成功「已清空未分类」/ 失败「清空失败」/ 部分失败列计数）。 */
export function renderUncatPruneToasts(h, toasts, handlers = {}) {
  const list = Array.isArray(toasts) ? toasts : [];
  if (list.length === 0) return null;
  const onDismiss = typeof handlers.onDismiss === 'function' ? handlers.onDismiss : () => {};
  return h('div', {
    key: 'sh-uncat-toasts',
    className: 'sh-uncat-toasts',
    style: UNCAT_PRUNE_STYLE.toasts,
  },
    ...list.map((item) => h('div', {
      key: item.id,
      className: 'sh-uncat-toast',
      role: 'status',
      'aria-live': 'polite',
      'data-sh-uncat-toast': item.id,
      'data-sh-uncat-toast-text': item.text,
      style: UNCAT_PRUNE_STYLE.toast,
      onClick: () => onDismiss(item.id),
    }, item.text)));
}
