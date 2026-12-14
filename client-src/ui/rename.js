// U27 P4 行内改名：纯逻辑（本文件中段）+ 行内编辑器渲染（`renderRenameEditor`）。
//
// 改名是本卡唯一的写操作，只走一条路：接缝的 `rpc` 发 `sessions.rename`，参数只有
// `{sessionId, name}`（§4.4 B）。组件自己不订阅事件、不新增状态层——pending 只有一份
// 极小的本地表（U31 的通用乐观引擎合并后由它取代，这里不另造第二套）。
//
// 契约钉子（改任何一条都要先改 U-standalone-host-tech-spec，§9.2）：
// - §4.4 B `sessions.rename`：`trim` 后 1–40、去控制字符、允许重名；**空串/纯空白拒绝**
//   ——与「打开时空串=缺省」（§4.4 C）不同，这是本卡第一风险。壳一律不发空名，也不把
//   空名当"沿用原名"。
// - §4.5 E11 `session.renamed {id, name, session}`：回执成功或它先到者清 pending。
// - UI §9.2：3s 无回执/回执失败 → 回滚原名 + danger 左竖条 + toast + 原因（4s）。
// - UI §4.5：Enter/失焦提交；Esc 取消（不发请求）；保存中再次 Enter 忽略；closing 不可编辑。
import { ACTION_NAMES } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';
import { formatMessage, translateZh, zh } from '../lib/i18n.js';

/**
 * 动作名只从冻结族表里取：名字只许住在 `host/protocol.js`（G4），在壳里再写一份
 * 就是第 40 个"定义点"。按族内后缀挑，不按下标、也不写字面量（族表重排时下标会
 * 静默指向别的动作；字面量则会被 `architecture` 的 G4 守卫判成第二份冻结表）。
 */
export const RENAME_ACTION = (() => {
  const name = (ACTION_NAMES.SESSIONS ?? []).find((entry) => entry.endsWith('.rename'));
  if (name === undefined) throw new Error('rename: the frozen table (§4.4 B) has no session rename action');
  return name;
})();

/** §4.4 B：`name` 的长度区间（trim 后按字符数）。 */
export const RENAME_NAME_MIN = 1;
export const RENAME_NAME_MAX = 40;

/** UI §9.2：3s 只是"还没对账"的界，到点即回滚（不是"再等等"）。 */
export const RENAME_TIMEOUT_MS = 3_000;
/** toast 停留时间（4s，UI §9.2 失败回滚一列）。 */
export const RENAME_TOAST_MS = 4_000;

/** UI §4.5 / §9.2 的固定文案，逐条照抄规格，不在这里另造说法（zh 兼容默认值）。 */
export const RENAME_TEXT = Object.freeze({
  menu: zh.renameMenu,
  placeholder: zh.renamePlaceholder,
  emptyHint: zh.renameEmptyHint,
  tooLongHint: formatMessage(zh.renameTooLongHint, { max: RENAME_NAME_MAX }),
  closingTooltip: zh.renameClosingTooltip,
  failed: zh.renameFailed,
  noReason: zh.hostNoReply,
  // §6.1 按钮文案：`S.btn.retry` / `S.btn.dismiss`。
  retry: zh.retry,
  dismiss: zh.dismiss,
});

/**
 * 名称的取值规则：trim + 去控制字符，然后判 1–40（§4.4 B）。
 *
 * 与 `new-session.js` 的 `normalizeSessionName` 是**两条规则**，不是同一条的两种写法：
 * 打开时空结果表示"没给名字"（主机填兜底名），改名时空结果必须拒绝。所以这里不调它，
 * 免得两张卡的语义在共用函数里混成一条（拆分卡 U27 的「风险」一栏）。
 *
 * @param {unknown} value
 * @returns {{ ok: true, name: string } | { ok: false, hint: string }}
 */
export function normalizeRenameName(value, t = translateZh) {
  const translate = typeof t === 'function' ? t : translateZh;
  if (typeof value !== 'string') return { ok: false, hint: translate('renameEmptyHint') };
  // 控制字符先剥再 trim：纯控制字符的输入剥完就是空串，必须与纯空白同判。
  let stripped = '';
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    stripped += char;
  }
  const name = stripped.trim();
  if (name.length < RENAME_NAME_MIN) return { ok: false, hint: translate('renameEmptyHint') };
  if (name.length > RENAME_NAME_MAX) return { ok: false, hint: translate('renameTooLongHint', { max: RENAME_NAME_MAX }) };
  return { ok: true, name };
}

/** closing 是终态前的一瞬：改名与 close 单飞，关闭中一律不可编辑（§4.4 B、UI §4.2）。 */
export function canRenameSession(entry) {
  return entry !== null && typeof entry === 'object' && textValue(entry.id) !== '' && entry.state !== 'closing';
}

/**
 * 一个会话行当前该显示什么名字、带什么视觉（UI §4.5 / §11.4 的四态）。
 *
 * `rename` 是 pending 记录（`null` = 没在改名）：
 * - 编辑中：仍是原名（输入框里才是草稿）；
 * - 保存中：**新名立即显示** + 1px accent 虚线底——这是乐观落地，不是等回执才改；
 * - 回滚后：原名 + danger 左竖条（保留到下一次操作，UI §9.1 第 3 条）。
 *
 * 主机先把名字改了（回执/事件已落到投影）而 pending 还在时，以主机那份为准：不改的话
 * 行上会一直显示 pending 的新名，3s 到点还会把主机的正确值"回滚"回旧名。
 *
 * @returns {{ name: string, pending: boolean, failed: boolean }}
 */
export function renameDisplayOf(entry, rename = null) {
  const name = entry !== null && typeof entry === 'object' ? textValue(entry.name) : '';
  if (rename === null || typeof rename !== 'object') return Object.freeze({ name, pending: false, failed: false });
  if (rename.pending === true) {
    const target = textValue(rename.name);
    return Object.freeze({
      name: target === '' || name === target ? name : target,
      // 主机投影已经是目标名 = 这条 pending 已被事件对账掉（只差清虚线那一帧）。
      pending: target === '' || name !== target,
      failed: false,
    });
  }
  return Object.freeze({ name, pending: false, failed: rename.failed === true });
}

/**
 * 可用性判据：closing 不可编辑；**编辑中或保存中**都不许再开一个编辑器
 * （UI §4.5「重复提交」/ §9.3「同一会话同时只允许 1 个 pending 写操作」）。
 *
 * `rename` 传编辑器快照（`{editing, pending}`）或 `null`；过去只认 `rename.state`，
 * 而调用点传的是 pending 记录（没有 `state`），于是保存中经 ⋯/F2 还能再开一个输入框
 * ——Enter 被 `submit` 的 pending 守卫吞掉，看起来像"点了没反应"（评审 N3）。
 */
export function canBeginRename(entry, rename = null) {
  if (!canRenameSession(entry)) return false;
  if (rename === null || typeof rename !== 'object') return true;
  if (rename.state === 'editing' || rename.state === 'saving') return false;
  const sessionId = textValue(entry?.id);
  if (rename.editing !== null && typeof rename.editing === 'object'
    && textValue(rename.editing.sessionId) === sessionId) return false;
  const pending = rename.pending !== null && typeof rename.pending === 'object' ? rename.pending[sessionId] : undefined;
  return pending === undefined;
}

/**
 * 键盘入口判定：F2 在**没有修饰键**时打开行内改名；焦点在输入框/终端/标签页时不劫持
 * （UI §2 第 4 条）。`target` 是事件目标（DOM 元素或测试里的 `{tagName, contentEditable}`）。
 */
export function isRenameKey(e) {
  if (e === null || typeof e !== 'object') return false;
  if (e.key !== 'F2') return false;
  if (e.altKey === true || e.ctrlKey === true || e.metaKey === true) return false;
  return !isTypingTarget(e.target);
}

function isTypingTarget(target) {
  if (target === null || typeof target !== 'object') return false;
  if (target.isContentEditable === true) return true;
  const inside = target.closest;
  if (typeof inside === 'function'
    && inside.call(target, 'input, textarea, select, [contenteditable="true"], .xterm, .sh-tab, [data-sh-tab]') !== null) {
    return true;
  }
  const tag = textValue(target.tagName);
  return tag !== '' && ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tag.toUpperCase());
}

/**
 * 一次改名提交。**只有两条失败路径**：校验失败（`reason='validation'`，不发请求）与
 * 回执 `ok:false`（`reason='rpc'`）。3s 超时不在这里——它由编辑器的计时器判（见
 * `createRenameEditor` 的 `expire`），因为"回执晚到"与"根本没回执"在接缝上是同一件事。
 *
 * 参数只有 `{sessionId, name}`：`project`/`agent` 不是参数（K3，它们来自令牌）。
 */
export async function commitRename(connection, { sessionId, name } = {}, t = translateZh) {
  const translate = typeof t === 'function' ? t : translateZh;
  const id = textValue(sessionId);
  if (id === '') return Object.freeze({ ok: false, reason: 'validation', hint: translate('renameEmptyHint') });
  const cleaned = normalizeRenameName(name, translate);
  if (!cleaned.ok) return Object.freeze({ ok: false, reason: 'validation', hint: cleaned.hint });
  if (connection === null || typeof connection !== 'object' || typeof connection.rpc !== 'function') {
    throw new TypeError('commitRename needs the renderer-to-host connection seam');
  }
  let result;
  try {
    result = await connection.rpc(RENAME_ACTION, { sessionId: id, name: cleaned.name });
  } catch (error) {
    return Object.freeze({
      ok: false,
      reason: 'rpc',
      error: Object.freeze({ code: 'connection/rpc-failed', message: renameErrorMessageOf(error) }),
    });
  }
  if (result === null || typeof result !== 'object' || result.ok !== true) {
    const error = result !== null && typeof result === 'object' && result.error !== null && typeof result.error === 'object'
      ? result.error
      : {};
    return Object.freeze({
      ok: false,
      reason: 'rpc',
      error: Object.freeze({
        code: textValue(error.code) || 'session/rename-failed',
        message: typeof error.message === 'string' ? error.message : '',
      }),
    });
  }
  const value = result.value !== null && typeof result.value === 'object' ? result.value : {};
  return Object.freeze({
    ok: true,
    reason: '',
    name: cleaned.name,
    // 回执里的整条投影就是主机那份事实（§4.4 B `{session}`）；没有就由树按 id 覆盖名字。
    session: value.session !== null && typeof value.session === 'object' ? value.session : null,
  });
}

/** 原因行：`code · message`（UI §4.4 / §11.4 的 toast 写法）；缺码就只给消息。 */
export function renameReasonOf(error) {
  if (error === null || typeof error !== 'object') return textValue(error);
  const code = textValue(error.code);
  const message = typeof error.message === 'string' ? error.message : '';
  if (message === '') return code;
  return code === '' ? message : `${code} · ${message}`;
}

function renameErrorMessageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function renameScheduleOf(options) {
  // U36 缺陷 B4：同 new-session——定时器必须用闭包调，detached `setTimeout` 在浏览器里
  // 抛 `Illegal invocation`，提交与 toast 都走不到。
  const set = typeof options?.setTimeout === 'function'
    ? (callback, ms, ...rest) => options.setTimeout(callback, ms, ...rest)
    : (callback, ms) => setTimeout(callback, ms);
  const clear = typeof options?.clearTimeout === 'function'
    ? (handle) => options.clearTimeout(handle)
    : (handle) => clearTimeout(handle);
  return { set, clear };
}

/**
 * 本卡的最小本地 pending 表（**不是**第二个通用乐观引擎，U33 统一）。
 *
 * 一张 `sessionId → 记录` 的表就够：同一会话同时只允许 1 个 pending 写操作（UI §9.3），
 * 记录里只有目标名、原名与一个 timeout 句柄。三个出口都会落到同一次 `settle`：
 * 回执成功、E11 先到、3s 超时。
 */
export function createRenameEditor(connection, options = {}) {
  const schedule = renameScheduleOf(options);
  const now = typeof options?.now === 'function' ? options.now : () => Date.now();
  const t = typeof options?.t === 'function' ? options.t : translateZh;
  const listeners = new Set();
  const timers = new Map();
  const toasts = new Map();
  let seq = 0;

  const snapshot = {
    editing: null,
    pending: Object.freeze({}),
    failed: Object.freeze({}),
    toasts: Object.freeze([]),
  };

  const publish = (patch) => {
    Object.assign(snapshot, patch);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const clearTimer = (key) => {
    const timer = timers.get(key);
    if (timer !== undefined) schedule.clear(timer);
    timers.delete(key);
  };

  /** 3s 到点仍然没有回执/事件：按失败处理（回滚 + toast），不无限等。 */
  const expire = (id, opId) => {
    const current = snapshot.pending[id];
    if (current === undefined || current.opId !== opId) return;
    settle(id, { ok: false, error: { code: 'session/rename-timeout', message: t('hostNoReply') } });
  };

  const toast = (text, reason, failed, sessionId = '') => {
    seq += 1;
    const toastId = `rename-${seq}`;
    const next = [...snapshot.toasts, Object.freeze({ id: toastId, text, reason, failed, sessionId })];
    publish({ toasts: Object.freeze(next) });
    const timer = schedule.set(() => {
      toasts.delete(toastId);
      publish({ toasts: Object.freeze(snapshot.toasts.filter((item) => item.id !== toastId)) });
    }, RENAME_TOAST_MS);
    toasts.set(toastId, timer);
    return toastId;
  };

  /**
   * 三出口共用的一次结算：pending 出表，成功清虚线，失败回滚 + danger 竖条 + toast。
   *
   * 成功时把 `result.session` 原样交回调用方——**回执就是主机那份事实**（§4.4 B `{session}`），
   * 调用方必须拿它落地（UI §9.3「回执成功 → 用回执数据落地」）。只清 pending 等 E11 是不行的：
   * 生产 E11 由主机事件接线负责，没接上时行会永久停在旧名。
   */
  const settle = (id, result) => {
    const current = snapshot.pending[id];
    if (current === undefined) return null;
    clearTimer(id);
    const { [id]: _gone, ...rest } = snapshot.pending;
    if (result?.ok === true) {
      const { [id]: _cleared, ...failedRest } = snapshot.failed;
      publish({ pending: Object.freeze(rest), failed: Object.freeze(failedRest) });
      const session = result.session !== null && typeof result.session === 'object' ? result.session : null;
      return Object.freeze({ ok: true, sessionId: id, name: session?.name !== undefined ? textValue(session.name) : current.name, session });
    }
    const reason = renameReasonOf(result?.error);
    publish({
      pending: Object.freeze(rest),
      failed: Object.freeze({ ...snapshot.failed, [id]: Object.freeze({ reason, at: now() }) }),
    });
    // 「重试」要能重新打开同一行的编辑器，所以失败 toast 必须记住是哪个会话。
    toast(t('renameFailed'), reason || t('hostNoReply'), true, id);
    return Object.freeze({ ok: false, sessionId: id, name: current.name, previous: current.previous, reason });
  };

  const controller = {
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,

    /** 进入编辑：草稿初值是当前名字（UI §4.5：原值全选由渲染层做）。 */
    begin(id, value = '') {
      const sessionId = textValue(id);
      if (sessionId === '') return null;
      const editing = Object.freeze({
        sessionId,
        draft: typeof value === 'string' ? value : textValue(value),
        hint: '',
        key: `rename-${(seq += 1)}`,
      });
      publish({ editing });
      return editing;
    },

    /** 输入：只改草稿并清掉上一次的行内提示。 */
    input(value) {
      if (snapshot.editing === null) return;
      publish({ editing: Object.freeze({ ...snapshot.editing, draft: String(value ?? ''), hint: '' }) });
    },

    /** Esc：只关编辑器，**不发请求**（UI §4.5）。 */
    cancel() {
      if (snapshot.editing === null) return;
      publish({ editing: null });
    },

    /** 输入为空时 Enter 不提交，只给行内提示，编辑不退出（UI §4.5「校验失败」）。 */
    reject(hint) {
      if (snapshot.editing === null) return;
      publish({ editing: Object.freeze({ ...snapshot.editing, hint }) });
    },

    /**
     * Enter / 失焦 = 提交。保存中再次提交**直接忽略**：不叠加请求（UI §4.5）。
     * 返回 `null` 表示这次什么都没发，调用方据此不期待任何回执。
     */
    async submit(entry, draft) {
      const sessionId = textValue(entry?.id);
      if (sessionId === '') return null;
      // 同一会话同时只允许 1 个 pending 写操作（UI §9.3）：保存中再提交**忽略**，不叠加请求。
      if (snapshot.pending[sessionId] !== undefined) return null;
      const cleaned = normalizeRenameName(draft, t);
      if (!cleaned.ok) {
        controller.reject(cleaned.hint);
        return Object.freeze({ ok: false, reason: 'validation', hint: cleaned.hint });
      }
      const previous = textValue(entry?.name);
      // 同名不是写操作：不发请求，编辑器直接关（主机那边同名也是幂等成功，见 host-contract）。
      if (cleaned.name === previous) {
        publish({ editing: null });
        return Object.freeze({ ok: true, reason: 'unchanged', name: cleaned.name });
      }
      seq += 1;
      const opId = `rename-${seq}`;
      // 乐观：新名立即显示 + 虚线底，输入框消失（UI §4.5「保存中」）。
      publish({
        editing: null,
        pending: Object.freeze({
          ...snapshot.pending,
          [sessionId]: Object.freeze({ sessionId, name: cleaned.name, previous, opId }),
        }),
        failed: Object.freeze(Object.fromEntries(Object.entries(snapshot.failed).filter(([key]) => key !== sessionId))),
      });
      const timer = schedule.set(() => expire(sessionId, opId), RENAME_TIMEOUT_MS);
      timers.set(sessionId, timer);
      const result = await commitRename(connection, { sessionId, name: cleaned.name }, t);
      // 回执晚于超时 / 晚于事件：那次结算已经做过了，迟到的回执只作废，不再结算一次。
      if (snapshot.pending[sessionId]?.opId !== opId) return Object.freeze(result);
      return settle(sessionId, result);
    },

    /**
     * E11 `session.renamed {id, name}` 先到：清 pending 虚线（与回执成功同一出口）。
     * 主机是唯一事实，所以这里只认 id，不比对名字。
     */
    event(id, name = '') {
      const sessionId = textValue(id);
      if (sessionId === '') return null;
      if (snapshot.editing !== null && snapshot.editing.sessionId === sessionId) {
        // 别的窗口改了同一个会话：编辑器让位给主机事实，免得以旧值覆盖。
        publish({ editing: null });
      }
      return settle(sessionId, { ok: true, name });
    },

    /** 回执失败的手工结算（面板显式转错时用；与 `submit` 内那条同一出口）。 */
    fail(id, error) {
      const sessionId = textValue(id);
      if (sessionId === '') return null;
      return settle(sessionId, { ok: false, error });
    },

    /** 关掉 toast（用户点「知道了」）。 */
    dismissToast(toastId) {
      if (textValue(toastId) === '') return;
      const timer = toasts.get(toastId);
      if (timer !== undefined) schedule.clear(timer);
      toasts.delete(toastId);
      publish({ toasts: Object.freeze(snapshot.toasts.filter((item) => item.id !== toastId)) });
    },

    /** 点击行 = 用户下一次操作：清掉该行的失败竖条（UI §9.4「保留到该行下一次被点击」）。 */
    clearFailed(id) {
      const sessionId = textValue(id);
      if (sessionId === '' || snapshot.failed[sessionId] === undefined) return;
      const { [sessionId]: _gone, ...rest } = snapshot.failed;
      publish({ failed: Object.freeze(rest) });
    },

    dispose() {
      for (const timer of timers.values()) schedule.clear(timer);
      timers.clear();
      for (const timer of toasts.values()) schedule.clear(timer);
      toasts.clear();
      listeners.clear();
    },
  };

  return controller;
}

// ---------------------------------------------------------------------------
// 渲染：行内编辑器与 toast
// ---------------------------------------------------------------------------

/** UI §4.5：输入框宽 160–240px、高 22px（这里取上限 240，名称 40 字符才装得下）。 */
const RENAME_STYLE = Object.freeze({
  input: {
    width: '240px',
    minWidth: '160px',
    maxWidth: '240px',
    height: '22px',
    padding: '0 6px',
    border: '1px dashed var(--sh-accent)',
    borderRadius: '4px',
    background: 'var(--sh-bg-1)',
    color: 'var(--sh-text-1)',
    font: 'inherit',
  },
  hint: { color: 'var(--sh-danger)', font: 'var(--sh-font-11)', flex: '0 0 auto' },
  name: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  // 保存中：1px accent 虚线底边（不是边框、不是背景——名字还是可读的）。
  pending: { borderBottom: '1px dashed var(--sh-accent)' },
  // 失败横幅（§9.4）：底部居中、宽 ≤ 420、--sh-shadow-3、停留 4s。
  toast: {
    width: '420px',
    maxWidth: 'calc(100vw - 32px)',
    padding: '8px 12px',
    // UI §10 硬检查②：P4 的浮层（失败 toast）与其它弹层同一圆角 --sh-radius-5（16）。
    // 行内输入框仍属 C13（不是弹层），保留自己的小圆角。
    borderRadius: 'var(--sh-radius-5)',
    background: 'var(--sh-bg-2)',
    color: 'var(--sh-text-1)',
    boxShadow: 'var(--sh-shadow-3)',
    font: 'var(--sh-font-12)',
    pointerEvents: 'auto',
  },
  // 容器只负责定位：底部居中、z-toast=40、不挡其它点击。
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

/**
 * 行内编辑器（UI §4.5）：原地替换节点文本。
 *
 * 输入框出现即**全选**（UI §4.5「输入框全选」）：`autoFocus` 只负责聚焦，全选靠挂载后的
 * `select()`——输入框的 ref 记在这里，由 `selectActiveRenameInput()` 在树重画后调用一次
 * （与 `ui-state.js` 的 `activeSearchInput` 同一手法，不额外引状态层）。
 *
 * 这里只负责形状与四个键：Enter 提交、Esc 取消（不发请求）、失焦提交、空值 Enter 提示。
 */
let activeRenameInput = null;

/**
 * 树每次重画后调用：把刚挂上的行内输入框全选。
 *
 * 只在本帧新出现（`pendingSelect` 为真）时 select，不在每次重画里抢用户的选区。
 */
export function selectActiveRenameInput() {
  const element = activeRenameInput;
  activeRenameInput = null;
  if (element === null || typeof element !== 'object') return false;
  if (typeof element.focus === 'function') element.focus();
  if (typeof element.select === 'function') element.select();
  return true;
}

export function renderRenameEditor(h, rename, handlers = {}) {
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const actions = {
    onInput: typeof handlers.onInput === 'function' ? handlers.onInput : () => {},
    onSubmit: typeof handlers.onSubmit === 'function' ? handlers.onSubmit : () => {},
    onCancel: typeof handlers.onCancel === 'function' ? handlers.onCancel : () => {},
  };
  if (rename === null || typeof rename !== 'object') return null;
  const keyDown = (event) => {
    if (event === null || typeof event !== 'object') return;
    if (event.key === 'Enter') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      actions.onSubmit(rename.draft);
      return;
    }
    if (event.key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      actions.onCancel();
    }
  };
  return h('input', {
    key: rename.key,
    type: 'text',
    className: 'sh-tree-rename-input',
    'aria-label': t('renamePlaceholder'),
    placeholder: t('renamePlaceholder'),
    // 41 字符以上由 `normalizeRenameName` 拒（主机口径一致），这里不设 maxLength 把输入吃掉。
    value: rename.draft,
    autoFocus: true,
    ref: (element) => {
      // 只在"这一帧刚挂上一个新输入框"时记它；卸载（null）时清掉，免得对着死节点全选。
      activeRenameInput = element;
    },
    style: RENAME_STYLE.input,
    'data-sh-rename-input': rename.sessionId,
    onInput: (event) => {
      const target = event !== null && typeof event === 'object' ? event.target : null;
      actions.onInput(target !== null && typeof target === 'object' ? target.value : '');
    },
    onKeyDown: keyDown,
    // 失焦 = 提交（UI §4.5）。Esc 已先关掉编辑器，那时这里看到的是 null，不会再发一次。
    onBlur: () => actions.onSubmit(rename.draft),
    // 点输入框不许冒泡到行上（单击选中、双击改名）。
    onClick: (event) => {
      if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation();
    },
    onDoubleClick: (event) => {
      if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation();
    },
  });
}

/** 行内提示（空名 Enter）：12px danger，附在编辑器后面，不挡住行本身。 */
export function renderRenameHint(h, rename) {
  if (rename === null || typeof rename !== 'object' || textValue(rename.hint) === '') return null;
  return h('span', {
    key: 'rename-hint',
    className: 'sh-tree-rename-hint',
    'data-sh-rename-hint': rename.sessionId,
    style: RENAME_STYLE.hint,
  }, rename.hint);
}

/**
 * 失败 toast（UI §9.1 第 3 条 / §9.4「失败横幅」）：底部居中、宽 ≤ 420、`--sh-shadow-3`、
 * `aria-live="polite"`，含标题 + 原因 + 动作（`重试` / `知道了`），停留 4s。
 *
 * 两个动作都必须**真的有用**：`知道了` 只关掉提示；`重试` 重新打开该行的编辑器
 * （原名已在回滚时复原，重试 = 再来一次，不叠加任何 pending）。
 */
export function renderRenameToasts(h, toasts, handlers = {}) {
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
    key: 'rename-toasts',
    className: 'sh-tree-toasts',
    // §9.4 失败横幅：底部居中、层叠 z-toast(40)。
    style: RENAME_STYLE.toasts,
  },
    ...list.map((item) => h('div', {
      key: item.id,
      className: item.failed === true ? 'sh-tree-toast sh-tree-toast-failed' : 'sh-tree-toast',
      role: 'status',
      'aria-live': 'polite',
      'data-sh-rename-toast': item.id,
      style: RENAME_STYLE.toast,
    },
      h('span', { key: 'text', className: 'sh-tree-toast-text' }, item.text),
      item.reason === '' ? null : h('span', { key: 'reason', className: 'sh-tree-toast-reason', 'data-sh-rename-reason': item.reason }, ` · ${item.reason}`),
      // 重试只在有回滚目标（`sessionId`）时才给：它重新打开同一行的编辑器。
      onRetry !== null && textValue(item.sessionId) !== ''
        ? h('button', {
          key: 'retry',
          type: 'button',
          className: 'sh-tree-toast-retry',
          'data-sh-rename-retry': item.sessionId,
          style: buttonStyle,
          onClick: () => onRetry(item.sessionId),
        }, t('retry'))
        : null,
      h('button', {
        key: 'dismiss',
        type: 'button',
        className: 'sh-tree-toast-dismiss',
        'data-sh-rename-dismiss': item.id,
        style: buttonStyle,
        onClick: () => onDismiss(item.id),
      }, t('dismiss')))));
}
