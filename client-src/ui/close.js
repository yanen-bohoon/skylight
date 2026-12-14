// U28 P5 关闭会话（无弹层，乐观）：纯逻辑（`createCloseController`）+ 渲染（pill / 灰字 / toast）。
//
// 关闭只走一条路：接缝的 `rpc` 发 `sessions.close`，参数只有 `{sessionId}`（§4.4 B）。
// pending 不自己造状态机——U31 的通用乐观引擎（`model/optimistic-ops.js`）已经把
// 单飞、30s「关闭未确认」、E7/E9 清 pending、会话消失=成功都定了，这里只做三件事：
//   1. 把引擎的信号翻成界面状态（pending 40% 灰 + pill、unconfirmed 灰字、failed 竖条）；
//   2. 把失败回执翻成 toast（`code · message` 原文，不翻译）；
//   3. 回执成功就把行交给调用方移除（E7 幂等覆盖）。
//
// 契约钉子（改任何一条都要先改 U-standalone-host-tech-spec，§9.2）：
// - §4.4 B `sessions.close`：单飞，并发的第二次挂到在飞那次上；成功后再调
//   `session/not-found`（已不在注册表）——**在飞期间收到 `session/not-found` 视为成功**
//   （会话已经没了 ≈ 关完了），不弹失败。
// - §4.5 E7 `session.closed {id, state:'closed', closedAt}`：行移除；E9 `session.state`
//   回滚成原状态：这一轮作废，pending 静默清掉（行由事件投影自己恢复原位）。
// - UI §4.6 / §11.3：无二次确认；行保留置灰 40% + pill「关闭中」；30s 未确认 →
//   恢复可点 + 行内灰字「关闭未确认」（`title` 说明）；失败 → 原位置恢复 + 2px danger
//   左竖条 + toast「关闭失败，会话已恢复 · 原因：code · message」[重试][知道了]。
// - UI §9.5：禁止「点完就把行删掉、失败了再凭记忆插回来」——行必须保留到回执/事件。
import { ACTION_NAMES } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';
import { translateZh, zh } from '../lib/i18n.js';
import { OPTIMISTIC_OP, OPTIMISTIC_SIGNAL, OPTIMISTIC_TIMEOUTS_MS, OptimisticOps } from '../model/optimistic-ops.js';

/**
 * 动作名只从冻结族表里取（G4）：按族内后缀挑，不写下标、不写字面量——与
 * `optimistic-ops.js` 的 `ACTION_OF` 是同一条规则的两侧，不是两份冻结表。
 */
export const CLOSE_ACTION = (() => {
  const name = (ACTION_NAMES.SESSIONS ?? []).find((entry) => entry.endsWith('.close'));
  if (name === undefined) throw new Error('close: the frozen table (§4.4 B) has no session close action');
  return name;
})();

/** UI §9.2：30s 无回执 → 「关闭未确认」（恢复可点，不是失败）。数字只从引擎的超时表取。 */
export const CLOSE_TIMEOUT_MS = OPTIMISTIC_TIMEOUTS_MS.close;
/** 失败 toast 停留时间（与 UI §9.2 改名失败 toast 同一档 4s）。 */
export const CLOSE_TOAST_MS = 4_000;

/** UI §6.1 / §7.7 的固定文案，逐条照抄规格，不在这里另造说法（zh 兼容默认值）。 */
export const CLOSE_TEXT = Object.freeze({
  action: zh.closeAction,
  pill: zh.closePill,
  unconfirmed: zh.closeUnconfirmed,
  unconfirmedTitle: zh.closeUnconfirmedTitle,
  failed: zh.closeFailed,
  noReason: zh.hostNoReply,
  retry: zh.retry,
  dismiss: zh.dismiss,
});

/** closing（已在关）不可再发一次 close——引擎单飞会挡，这里先给按钮态用。 */
export function canCloseSession(entry) {
  return entry !== null && typeof entry === 'object' && textValue(entry.id) !== '' && entry.state !== 'closing';
}

/** 原因行：`code · message`（UI §4.4 / §11.3 的 toast 写法）；缺码就只给消息。 */
export function closeReasonOf(error) {
  if (error === null || typeof error !== 'object') return textValue(error);
  const code = textValue(error.code);
  const message = typeof error.message === 'string' ? error.message : '';
  if (message === '') return code;
  return code === '' ? message : `${code} · ${message}`;
}

/** `session/not-found` 在关闭在飞时出现 = 会话已经没了，按成功收尾（§4.4 B 单飞脚注）。 */
function isNotFound(error) {
  return error !== null && typeof error === 'object' && textValue(error.code) === 'session/not-found';
}

/**
 * 关闭控制器：一棵树一个，包着 U31 的 `OptimisticOps`。
 *
 * 快照四张表，键都是 sessionId：
 * - `pending`：关闭中（40% 灰 + pill，行不可再点关闭）；
 * - `unconfirmed`：30s 到点仍未对账（行恢复可点 + 灰字「关闭未确认」）；
 * - `failed`：失败回执（danger 竖条，保留到该行下一次被点击）；
 * - `toasts`：失败 toast（文本 + 原因 + 重试目标）。
 *
 * 计时器走注入（`options.timers`），测试推进假表，绝不真等 30 秒。
 */
export function createCloseController(connection, options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const t = typeof options.t === 'function' ? options.t : translateZh;
  const schedule = options.timers ?? {
    set: (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => clearTimeout(handle),
  };
  const ops = new OptimisticOps({ now, timers: schedule, bootId: 'close' });
  const listeners = new Set();
  const toastTimers = new Map();
  let seq = 0;

  const snapshot = {
    pending: Object.freeze({}),
    unconfirmed: Object.freeze({}),
    failed: Object.freeze({}),
    toasts: Object.freeze([]),
  };

  const publish = (patch) => {
    Object.assign(snapshot, patch);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const toast = (text, reason, sessionId = '') => {
    seq += 1;
    const toastId = `close-${seq}`;
    const next = [...snapshot.toasts, Object.freeze({ id: toastId, text, reason, failed: true, sessionId })];
    publish({ toasts: Object.freeze(next) });
    const handle = schedule.set(() => {
      toastTimers.delete(toastId);
      publish({ toasts: Object.freeze(snapshot.toasts.filter((item) => item.id !== toastId)) });
    }, CLOSE_TOAST_MS);
    toastTimers.set(toastId, handle);
    return toastId;
  };

  // N2（U28 N3）：pending 的收敛必须按 opId——同一会话上一轮的迟到回执/事件不许
  // 清掉这一轮（第二轮点击会换一个新 opId，槽里只留最新的那一轮）。
  const isCurrentRound = (sessionId, opId) => {
    const current = snapshot.pending[sessionId];
    return current !== undefined && current.opId === opId;
  };

  const dropPending = (sessionId, opId) => {
    if (!isCurrentRound(sessionId, opId)) return false;
    const { [sessionId]: _gone, ...rest } = snapshot.pending;
    publish({ pending: Object.freeze(rest) });
    return true;
  };

  /** 引擎的超时信号：这里只认 30s「关闭未确认」（resolve 档，引擎已把这轮结束掉）。 */
  const unwatchOps = ops.watch((signal) => {
    if (signal.code !== OPTIMISTIC_SIGNAL.CLOSE_UNCONFIRMED.code) return;
    const sessionId = textValue(signal.sessionId);
    if (sessionId === '' || snapshot.pending[sessionId] === undefined) return;
    // 上一轮的超时信号迟到：pending 里已经是新一轮（opId 不同）时不许动它。
    if (textValue(signal.opId) !== '' && snapshot.pending[sessionId].opId !== signal.opId) return;
    const { [sessionId]: _gone, ...pendingRest } = snapshot.pending;
    const { [sessionId]: _old, ...unconfirmedRest } = snapshot.unconfirmed;
    publish({
      pending: Object.freeze(pendingRest),
      unconfirmed: Object.freeze({
        ...unconfirmedRest,
        [sessionId]: Object.freeze({ sessionId, at: now() }),
      }),
    });
  });

  const controller = {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,

    /**
     * 点 × = 关闭。单飞由引擎挡（重复点击拿回在飞那一个，不叠加请求）。
     * 返回 Promise：`{ ok, removed, sessionId, reason }`——`removed:true` 表示会话已从
     * 主机消失（回执成功或 `session/not-found`），调用方据此把行从树里移除（E7 幂等）。
     */
    async close(entry) {
      const sessionId = textValue(entry?.id);
      if (sessionId === '') return null;
      if (connection === null || typeof connection !== 'object' || typeof connection.rpc !== 'function') {
        throw new TypeError('createCloseController needs the renderer-to-host connection seam');
      }
      const began = ops.begin(OPTIMISTIC_OP.CLOSE, { action: CLOSE_ACTION, sessionId });
      if (began.ok !== true) {
        // busy：同一会话的第二次点击回到在飞那一个，不发第二个请求（§4.4 B 单飞）。
        return null;
      }
      const { [sessionId]: _oldHint, ...unconfirmedRest } = snapshot.unconfirmed;
      const { [sessionId]: _oldFail, ...failedRest } = snapshot.failed;
      publish({
        pending: Object.freeze({ ...snapshot.pending, [sessionId]: Object.freeze({ sessionId, opId: began.op.opId }) }),
        unconfirmed: Object.freeze(unconfirmedRest),
        failed: Object.freeze(failedRest),
      });
      let result;
      try {
        result = await connection.rpc(CLOSE_ACTION, { sessionId });
      } catch (error) {
        result = { ok: false, error: { code: 'connection/rpc-failed', message: error instanceof Error ? error.message : String(error) } };
      }
      // 引擎记账：回执先到就清（30s 计时器一起撤）；事件先清过也只做幂等覆盖。
      ops.settle(began.op.opId, result);
      const succeeded = result !== null && typeof result === 'object' && result.ok === true;
      const error = result !== null && typeof result === 'object' && result.error !== null && typeof result.error === 'object'
        ? result.error
        : null;
      if (succeeded || isNotFound(error)) {
        // N2：旧一轮的成功回执照样算它自己收尾，但不许删掉新一轮还在关的行。
        const current = isCurrentRound(sessionId, began.op.opId);
        dropPending(sessionId, began.op.opId);
        return Object.freeze({ ok: true, removed: true, sessionId, reason: '', stale: !current });
      }
      // 迟到的失败回执：只有它仍是当前一轮时才恢复行、弹 toast（N2）。
      if (dropPending(sessionId, began.op.opId)) {
        const reason = closeReasonOf(error) || t('hostNoReply');
        publish({
          failed: Object.freeze({ ...snapshot.failed, [sessionId]: Object.freeze({ reason, at: now() }) }),
        });
        toast(t('closeFailed'), reason, sessionId);
        return Object.freeze({ ok: false, removed: false, sessionId, reason });
      }
      return Object.freeze({ ok: false, removed: false, sessionId, reason: closeReasonOf(error) || t('hostNoReply'), stale: true });
    },

    /**
     * 主机事件帧（E7/E9/…）：只清 pending，不替事件画树——行移除/恢复由
     * `applyTreeFrame` 落投影。返回 true 表示快照变了，调用方重画一次。
     */
    event(frame) {
      const { cleared } = ops.observe(frame);
      if (cleared.length === 0) return false;
      let changed = false;
      const pending = { ...snapshot.pending };
      for (const op of cleared) {
        if (op.kind !== OPTIMISTIC_OP.CLOSE) continue;
        const sessionId = textValue(op.sessionId);
        // N2：事件清 pending 也只清它自己那一轮（旧 E7/E9 不许把新一轮的 40% 灰摘掉）。
        if (sessionId !== '' && pending[sessionId] !== undefined && pending[sessionId].opId === op.opId) {
          delete pending[sessionId];
          changed = true;
        }
      }
      if (changed) publish({ pending: Object.freeze(pending) });
      return changed;
    },

    /** 点行 = 用户下一次操作：清掉该行的失败竖条（UI §9.4「保留到该行下一次被点击」）。 */
    clearFailed(sessionId) {
      const id = textValue(sessionId);
      if (id === '' || snapshot.failed[id] === undefined) return;
      const { [id]: _gone, ...rest } = snapshot.failed;
      publish({ failed: Object.freeze(rest) });
    },

    /** 关掉 toast（用户点「知道了」）。 */
    dismissToast(toastId) {
      if (textValue(toastId) === '') return;
      const handle = toastTimers.get(toastId);
      if (handle !== undefined) schedule.clear(handle);
      toastTimers.delete(toastId);
      publish({ toasts: Object.freeze(snapshot.toasts.filter((item) => item.id !== toastId)) });
    },

    /** 与主机断开时全部清掉（引擎的 pending 与界面的三张表一起）。 */
    reset() {
      ops.reset();
      for (const handle of toastTimers.values()) schedule.clear(handle);
      toastTimers.clear();
      publish({
        pending: Object.freeze({}),
        unconfirmed: Object.freeze({}),
        failed: Object.freeze({}),
        toasts: Object.freeze([]),
      });
    },

    dispose() {
      unwatchOps();
      ops.reset();
      for (const handle of toastTimers.values()) schedule.clear(handle);
      toastTimers.clear();
      listeners.clear();
    },
  };

  return controller;
}

// ---------------------------------------------------------------------------
// 渲染：pill / 灰字 / toast
// ---------------------------------------------------------------------------

const CLOSE_STYLE = Object.freeze({
  // pill「关闭中」：与 agent 徽标同一档（11px、圆角 pill、--sh-bg-3 底，UI §1.3 / §7.4）。
  pill: {
    flex: '0 0 auto',
    padding: '0 6px',
    borderRadius: '999px',
    background: 'var(--sh-bg-3)',
    color: 'var(--sh-text-2)',
    font: 'var(--sh-font-11)',
  },
  // 30s 灰字「关闭未确认」：行内、非 danger（只是没对账，不是失败），title 给说明。
  unconfirmed: { flex: '0 0 auto', color: 'var(--sh-text-3)', font: 'var(--sh-font-11)' },
  // 失败 toast（§9.4）：底部居中、宽 ≤ 420、--sh-shadow-3、停留 4s。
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
});

/** 关闭中 pill（UI §4.6「中」：40% 不透明 + pill「关闭中」）。 */
export function renderClosingPill(h, sessionId, t = translateZh) {
  return h('span', {
    key: 'close-pill',
    className: 'sh-tree-close-pill',
    'data-sh-close-pill': sessionId,
    style: CLOSE_STYLE.pill,
  }, (typeof t === 'function' ? t : translateZh)('closePill'));
}

/** 30s 灰字「关闭未确认」：title 给说明（UI §11.3 ⑤）。 */
export function renderUnconfirmedHint(h, sessionId, t = translateZh) {
  const translate = typeof t === 'function' ? t : translateZh;
  return h('span', {
    key: 'close-unconfirmed',
    className: 'sh-tree-close-unconfirmed',
    'data-sh-close-unconfirmed': sessionId,
    title: translate('closeUnconfirmedTitle'),
    style: CLOSE_STYLE.unconfirmed,
  }, translate('closeUnconfirmed'));
}

/**
 * 失败 toast（UI §11.3 ④）：「关闭失败，会话已恢复 · 原因：code · message」+ [重试][知道了]。
 *
 * `重试` 必须真的有用：dismiss 当前 toast 后对该行**再发一次关闭**（行已原位恢复，
 * 重试就是再来一次，不叠加任何 pending）。
 */
export function renderCloseToasts(h, toasts, handlers = {}) {
  const list = Array.isArray(toasts) ? toasts : [];
  if (list.length === 0) return null;
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const onDismiss = typeof handlers.onDismiss === 'function' ? handlers.onDismiss : () => {};
  const onRetry = typeof handlers.onRetry === 'function' ? handlers.onRetry : null;
  const buttonStyle = {
    marginLeft: '8px',
    border: 'none',
    background: 'transparent',
    color: 'var(--sh-accent)',
    cursor: 'pointer',
    font: 'inherit',
  };
  return h('div', {
    key: 'close-toasts',
    className: 'sh-tree-toasts',
    style: CLOSE_STYLE.toasts,
  },
    ...list.map((item) => h('div', {
      key: item.id,
      className: 'sh-tree-toast sh-tree-toast-failed',
      role: 'status',
      'aria-live': 'polite',
      'data-sh-close-toast': item.id,
      style: CLOSE_STYLE.toast,
    },
      h('span', { key: 'text', className: 'sh-tree-toast-text' }, item.text),
      item.reason === '' ? null : h('span', { key: 'reason', className: 'sh-tree-toast-reason', 'data-sh-close-reason': item.reason }, t('closeReasonSuffix', { reason: item.reason })),
      onRetry !== null && textValue(item.sessionId) !== ''
        ? h('button', {
          key: 'retry',
          type: 'button',
          className: 'sh-tree-toast-retry',
          'data-sh-close-retry': item.sessionId,
          style: buttonStyle,
          onClick: () => onRetry(item.sessionId),
        }, t('retry'))
        : null,
      h('button', {
        key: 'dismiss',
        type: 'button',
        className: 'sh-tree-toast-dismiss',
        'data-sh-close-dismiss': item.id,
        style: buttonStyle,
        onClick: () => onDismiss(item.id),
      }, t('dismiss')))));
}
