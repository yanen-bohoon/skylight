// U29 关主机：P6 确认弹层 + 退出中状态机 + P12 停止态。
//
// 一条状态机、两个入口：顶栏 ⏻ 与窗口 ×（契约 §4.3 S1 / A7 修订）进的是**同一个**确认弹层，
// 「退出主机」之后一起走到 `host.stopping` → `host.stopped`，或者 60s 无回执停到 P12。
//
// 契约钉子（改任何一条都要先改 U-standalone-host-tech-spec，§9.2）：
// - §4.3 S1–S5：关主机只有一个出口——`host.shutdown`；剪断范围 `state ∈ opening/open/closing`。
// - §4.4 A：`host.shutdown{reason}`；`client.kind` 由壳的令牌/通道决定，渲染层**不传也不伪造**
//   ——它没有能力（K3：权限只由令牌定），传了也只是把 "shell" 抄进 payload。
// - §4.5 E1/E2/E3：进度只来自 `host.stopping{done,total,failed}`，收尾只来自 `host.stopped`。
// - UI §4.7 / F9 / §4.13：60s 无 `host.stopped` → P12「主机已停止」+ 原因「退出超时」。
//
// 为什么窗口 × 不能静默关：主机是独立进程，静默关窗只会让主机的剪断流程没人看进度，
// 一个正在烧录的会话要么被剪断（没人确认），要么留成孤儿进程（没人收尾）。所以 × 与 ⏻
// 走同一条路，人工确认之后仍由主机自己关（S4），壳里没有本地杀进程的出口。
import { ACTION_NAMES, EVENT_NAMES, RESET_EVENT_NAME, TIMEOUTS } from '../../host/protocol.js';
import { UNCATEGORIZED_PROJECT_KEY } from '../../host/project-scope.js';
import { textValue } from '../lib/values.js';
import { formatMessage, translateZh, zh } from '../lib/i18n.js';

/**
 * §4.4 A：动作名只从冻结动作表取（G4），壳里不另写一份字面量。
 * 按后缀挑而不是按下标：HOST 族只有三个名字，重排时下标会静默指向另一个动作。
 */
function frozenHostAction(suffix) {
  const name = ACTION_NAMES.HOST.find((action) => action.endsWith(suffix));
  if (name === undefined) throw new Error(`ui/shutdown: no host${suffix} action in the frozen table (§4.4 A)`);
  return name;
}
const HOST_SHUTDOWN_ACTION = frozenHostAction('.shutdown');
const HOST_STATUS_ACTION = frozenHostAction('.status');

/** §4.5 E1/E2/E3：三个主机事件的名字也只从冻结表取（顺序即 E1–E3）。 */
const HOST_EVENT = Object.freeze({
  state: EVENT_NAMES[0],
  stopping: EVENT_NAMES[1],
  stopped: EVENT_NAMES[2],
});

/** §4.3 S4/S5：60s 既是**主机**的收尾上限，也是壳等 `host.stopped` 的上限。 */
export const SHUTDOWN_TIMEOUT_MS = TIMEOUTS.HOST_SHUTDOWN_MS;

/**
 * 剪断范围（UI §4.7）：`closed` 不计。用白名单而不是"排除 closed"——主机将来多一个状态时，
 * 新状态默认**不**进剪断清单（少报一个，好过多报一个让人以为会丢）。
 */
export const CUT_STATES = Object.freeze(['opening', 'open', 'closing']);

/** 两个入口在 §4.3 S1 里是同一条路；测试与日志按这个键区分"谁点的"。 */
export const SHUTDOWN_ENTRY = Object.freeze({ power: 'power', windowClose: 'window-close' });

/** P6 的六个状态（UI §4.7「状态」表）+ 未开。 */
export const SHUTDOWN_PHASE = Object.freeze({
  idle: 'idle',
  confirm: 'confirm',
  stopping: 'stopping',
  stoppingFailed: 'stopping-failed',
  stopped: 'stopped',
  timeout: 'timeout',
});

/** UI §4.7 / §4.13 的固定文案；逐条照抄规格，不在这里另造说法（zh 兼容默认值）。 */
export const SHUTDOWN_TEXT = Object.freeze({
  title: zh.shutdownTitle,
  lead: zh.shutdownLead,
  cutListTitle: zh.shutdownCutListTitle,
  empty: zh.shutdownEmpty,
  cancel: zh.cancel,
  quit: zh.shellQuitTitle,
  retry: zh.retry,
  agentInUse: zh.shutdownAgentInUse,
  flashing: zh.shutdownFlashing,
  flashingNote: zh.shutdownFlashingNote,
  // 进度文案自己拼 done/total：两个数都是主机给的，原样落进去（UI §4.7「正在退出…（done/total）」）。
  progress: (done, total) => formatMessage(zh.shutdownProgress, { done, total }),
  quitFailed: (name) => formatMessage(zh.shutdownQuitFailed, { name }),
  reason: (line) => formatMessage(zh.shutdownReason, { line }),
  p12Title: zh.shutdownP12Title,
  p12Body: zh.shutdownP12Body,
  // UI §4.13 启动失败态：标题与副文逐字来自规格那一段，不与崩溃态混用。
  p12StartTitle: zh.shutdownP12StartTitle,
  p12StartBody: zh.shutdownP12StartBody,
  p12Timeout: zh.shutdownP12Timeout,
  p12Retry: zh.retry,
  p12Exit: zh.shutdownP12Exit,
});

function listOf(sessions) {
  return Array.isArray(sessions) ? sessions.filter((entry) => entry !== null && typeof entry === 'object') : [];
}

/**
 * 会话行的显示名：`displayName` 优先，没有才用 `name`。空名会读成「退出失败： 未能关闭」
 * （哪里都没错），所以最后退到 id。
 */
export function cutNameOf(session) {
  const display = textValue(session?.displayName);
  if (display !== '') return display;
  const name = textValue(session?.name);
  return name === '' ? textValue(session?.id) : name;
}

/** 会话行里那串"地址 · 参数"（UI §4.7 清单的第二段）。 */
function endpointOf(session) {
  const path = textValue(session?.path);
  const baud = Number.isInteger(session?.baudRate) ? String(session.baudRate) : '';
  if (path !== '') return baud === '' ? path : `${path} · ${baud}`;
  return textValue(session?.host);
}

/**
 * P6 清单 + 计数（纯函数）：只收剪断范围内的会话，按 项目 ／ agent 分组（UI §4.7）。
 *
 * 分组是规格，不是排版；组内按 `openedAt` 升序，和主机 S3 的关闭顺序（`openedAt` 逆序）反着，
 * 但用户看的是"先开的在上面"，与树一致。
 */
export function cutListOf(sessions) {
  const cut = listOf(sessions)
    .filter((session) => CUT_STATES.includes(session.state))
    .sort((left, right) => (Number(left.openedAt) || 0) - (Number(right.openedAt) || 0));
  const groups = [];
  const byKey = new Map();
  let agentCount = 0;
  let flashingCount = 0;
  for (const session of cut) {
    const project = textValue(session.project) === '' ? UNCATEGORIZED_PROJECT_KEY : textValue(session.project);
    const agent = textValue(session.agent);
    const key = `${project}\u0000${agent}`;
    let group = byKey.get(key);
    if (group === undefined) {
      group = { key, project, agent, rows: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    // UI §4.7：警告条数的是「openedBy=agent 且 open」——`opening`/`closing` 的 agent 已经
    // 不在决定什么了，把它们算进去只会让人以为还能拦得住。
    const agentInUse = session.openedBy === 'agent' && session.state === 'open';
    if (agentInUse) agentCount += 1;
    const flashing = session.sessionType === 'serial' && session.flashing === true;
    if (flashing) flashingCount += 1;
    group.rows.push(Object.freeze({
      id: textValue(session.id),
      name: cutNameOf(session),
      state: session.state,
      openedBy: session.openedBy,
      endpoint: endpointOf(session),
      agentInUse,
      flashing,
    }));
  }
  return Object.freeze({
    groups: Object.freeze(groups.map((group) => Object.freeze({ ...group, rows: Object.freeze(group.rows) }))),
    count: cut.length,
    agentCount,
    flashingCount,
  });
}

/** `code · message`（§6.1 第 4 条）：原因原样给，不在这里翻译。 */
function messageOf(error) {
  if (error === null || typeof error !== 'object') return '';
  const code = textValue(error.code);
  const message = typeof error.message === 'string' ? error.message : '';
  if (code === '') return message;
  return message === '' ? code : `${code} · ${message}`;
}

/**
 * 退出中状态机（UI §4.7「退出中」「退出失败」；F9 步 4/5）。
 *
 * 只有四个输入能动它：打开（⏻ / ×）、取消、发起退出、事件帧。计时器由装配处注入
 * （测试用假钟）；到 60s 仍没有 `host.stopped` 就停到 P12——**不重发** `host.shutdown`
 * （S4 到点由主机自己收尾，壳只负责别再等）。
 */
export function createShutdownController({ rpc, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = {}) {
  let snapshot = Object.freeze({
    phase: SHUTDOWN_PHASE.idle,
    entry: null,
    sessions: Object.freeze([]),
    cut: cutListOf([]),
    hostState: 'running',
    done: 0,
    total: 0,
    failed: 0,
    error: null,
    errorLine: '',
    failedName: '',
    stoppedReason: '',
    // U36 B3：这次 P12 是「主机启动失败」（主进程经 `host-failed` 交过来的码与消息），
    // 不是退出/崩溃。区别只影响标题、副文与「关不关窗」——码与消息照原样显示。
    startFailed: false,
    // 主机已收下这一次退出：弹层此后只前进不后退（UI §4.7「遮罩不可点」）。
    accepted: false,
  });
  const listeners = new Set();
  // 计时器的"号"是装配处给的（浏览器里是数字、Node 里是对象），只用来取消；`unref` 只有在
  // 它真的是对象时才有，所以照实际交回的东西判，而不是照号判。
  let timer = null;

  const publish = (patch) => {
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // 一个订阅者炸了不能拖住下一次点击。
      }
    }
  };

  const clearPending = () => {
    if (timer === null) return;
    if (typeof clearTimer === 'function') clearTimer(timer);
    timer = null;
  };

  const arm = () => {
    clearPending();
    // 0/负数 = 不超时（只给测试用，用来证明"这条用例靠的是真的计时器"）。
    if (!(SHUTDOWN_TIMEOUT_MS > 0)) return;
    timer = setTimer(() => {
      timer = null;
      // 到点还没收到 `host.stopped`：停在 P12 停止态（F9 步 5），不假装"已退出"。
      if (snapshot.phase === SHUTDOWN_PHASE.stopping) publish({ phase: SHUTDOWN_PHASE.timeout });
    }, SHUTDOWN_TIMEOUT_MS);
    // 不该让一个空转的计时器吊着进程（浏览器里没有 unref，只在它有的时候调）。
    if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  };

  const settle = (next) => {
    clearPending();
    publish(next);
  };

  const resetFailure = { error: null, errorLine: '', failedName: '' };

  const controller = {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** 会话投影（树 / `sessions.reset` 给的那一份）：P6 只认它算剪断范围。 */
    setSessions(sessions) {
      const list = Object.freeze(listOf(sessions));
      publish({ sessions: list, cut: cutListOf(list) });
      return list;
    },

    /**
     * ⏻ 与 × 的入口：两处都调它，所以两处必然是同一个确认（F9 步 1）。
     * `error/stopped` 直接进 P12——那时候没有"退出"可确认（F9 步 1 的异常分支）。
     */
    open({ entry = SHUTDOWN_ENTRY.power, sessions = null, hostState = null, error = null } = {}) {
      // 退出中**不可关闭**：弹层只前进不后退（UI §4.7「遮罩不可点」）。
      if (snapshot.phase === SHUTDOWN_PHASE.stopping || snapshot.accepted === true) return snapshot;
      if (sessions !== null) controller.setSessions(sessions);
      if (hostState !== null && textValue(hostState) !== '') publish({ hostState: textValue(hostState) });
      const state = snapshot.hostState;
      if (state === 'error' || state === 'stopped') {
        const failure = error !== null && typeof error === 'object' && textValue(error.code) !== ''
          ? { error, errorLine: messageOf(error) }
          : {};
        settle({ phase: SHUTDOWN_PHASE.stopped, entry, stoppedReason: state === 'error' ? 'fatal' : 'shutdown', startFailed: false, ...failure });
        return snapshot;
      }
      // ⏻ 在 `starting` 时禁用（F9 步 1）；× 仍可开弹层（剪断范围此时通常是空的）。
      if (entry === SHUTDOWN_ENTRY.power && state === 'starting') return snapshot;
      settle({ phase: SHUTDOWN_PHASE.confirm, entry, done: 0, total: 0, failed: 0, accepted: false, stoppedReason: '', startFailed: false, ...resetFailure });
      return snapshot;
    },

    /**
     * U36 B3：主进程报「主机没起来」（`host/start-failed` 等失败信封）。
     *
     * 这是 P12 的启动失败态，**不是**退出：标题写「主机启动失败」、副文写主机没起来的
     * 后果，`code · message` 原样显示。窗口**不关**（`closeRequest` 对它返回 null）——
     * 退出失败时人还要看原因、按 [重试] 或 [退出]。
     */
    startFailed(error) {
      const failure = error !== null && typeof error === 'object'
        ? Object.freeze({
          code: textValue(error.code),
          message: typeof error.message === 'string' ? error.message : '',
        })
        : null;
      settle({
        hostState: 'error',
        phase: SHUTDOWN_PHASE.stopped,
        entry: SHUTDOWN_ENTRY.power,
        stoppedReason: 'fatal',
        accepted: false,
        startFailed: true,
        error: failure,
        errorLine: messageOf(failure),
      });
      return snapshot;
    },

    /** [取消] / Esc / 点遮罩：关弹层，**不发任何请求**，也不改变任何会话。 */
    cancel() {
      if (snapshot.phase !== SHUTDOWN_PHASE.confirm) return snapshot;
      settle({ phase: SHUTDOWN_PHASE.idle, entry: null, ...resetFailure });
      return snapshot;
    },

    /**
     * [退出主机] / 失败后 [重试]：唯一的关机出口。参数只有 `reason`（§4.4 A）；
     * `client.kind` **不在这里**——它由壳的令牌/通道决定，渲染层没有能力伪造（§4.1 K3）。
     */
    async requestShutdown() {
      if (snapshot.phase !== SHUTDOWN_PHASE.confirm && snapshot.phase !== SHUTDOWN_PHASE.stoppingFailed) {
        return snapshot;
      }
      const total = snapshot.cut.count;
      publish({ phase: SHUTDOWN_PHASE.stopping, done: 0, total, failed: 0, accepted: true, ...resetFailure });
      arm();
      let answer;
      try {
        answer = await rpc(HOST_SHUTDOWN_ACTION, { reason: 'shell-quit' });
      } catch (error) {
        answer = { ok: false, error: { code: 'host/not-running', message: error?.message ?? String(error) } };
      }
      // 回执回来之前可能已经超时：那时弹层已经停在 P12，回执不能再把它拽回来。
      if (snapshot.phase !== SHUTDOWN_PHASE.stopping) return snapshot;
      if (answer !== null && typeof answer === 'object' && answer.ok === true) {
        const value = answer.value !== null && typeof answer.value === 'object' ? answer.value : {};
        // `alreadyStopping` 不是失败：另一个窗口已经点了退出，等它的进度即可（§4.4 A）。
        publish({ total: Number.isInteger(value.total) && value.total >= 0 ? value.total : total });
        return snapshot;
      }
      // 主机没收下（`host/human-only` / `host/shutting-down` / 连不上）：停在弹层里给原因与 [重试]。
      settle({
        phase: SHUTDOWN_PHASE.stoppingFailed,
        accepted: false,
        error: answer?.error ?? null,
        errorLine: messageOf(answer?.error),
      });
      return snapshot;
    },

    /** `/events` 一帧（§4.5 E1/E2/E3）。返回是否消费了这一帧（订阅方据此跳过重画）。 */
    onEvent(frame) {
      if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return false;
      const data = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
      if (frame.type === HOST_EVENT.state) {
        const next = textValue(data.host?.state);
        if (next === '') return false;
        // E1 `running→stopping` 是"主机收下了"的第二个证据（回执可能丢）。
        if (next === 'error' || next === 'stopped') {
          settle({ hostState: next, phase: SHUTDOWN_PHASE.stopped, stoppedReason: next === 'error' ? 'fatal' : 'shutdown' });
          return true;
        }
        publish({ hostState: next });
        return true;
      }
      if (frame.type === HOST_EVENT.stopping) {
        // E2 只在退出中改状态：没点退出就收到进度，说明别的入口在关主机，弹层不该自己跳进去。
        if (snapshot.phase !== SHUTDOWN_PHASE.stopping) return true;
        const done = Number.isInteger(data.done) && data.done > 0 ? data.done : 0;
        const total = Number.isInteger(data.total) && data.total > 0 ? data.total : snapshot.total;
        const failed = Number.isInteger(data.failed) && data.failed > 0 ? data.failed : 0;
        publish({ done, total, failed });
        return true;
      }
      if (frame.type === HOST_EVENT.stopped) {
        // E3：收尾了。弹层关、窗口交给装配处关（F9 步 5）；原因落进 P12 的副文。
        settle({
          phase: SHUTDOWN_PHASE.stopped,
          hostState: 'stopped',
          accepted: true,
          stoppedReason: textValue(data.reason) === '' ? 'shutdown' : textValue(data.reason),
        });
        return true;
      }
      return false;
    },

    /**
     * 某一会话关不下去（E8 `session.error` 或关闭回执失败）：弹层内 danger 错误条 + 原因（F9 步 4）。
     * 记下名字是为了「退出失败：{name} 未能关闭」有话说。
     */
    failSession(sessionId, error) {
      if (snapshot.phase !== SHUTDOWN_PHASE.stopping) return snapshot;
      const id = textValue(sessionId);
      const row = snapshot.cut.groups.flatMap((group) => group.rows).find((entry) => entry.id === id);
      settle({
        phase: SHUTDOWN_PHASE.stoppingFailed,
        accepted: true,
        failedName: row !== undefined ? row.name : id,
        error: error ?? null,
        errorLine: messageOf(error),
      });
      return snapshot;
    },

    /**
     * 装配处读它决定窗口要不要关：只有 `host.stopped` 之后才有值（F9 步 5）。
     *
     * U36 B3：启动失败时主机从来就没起来，窗口必须留着画 P12（否则码与消息没处显示），
     * 所以这一态不请求关窗。
     */
    closeRequest: () => (snapshot.phase === SHUTDOWN_PHASE.stopped && snapshot.startFailed !== true
      ? { reason: snapshot.stoppedReason === '' ? 'shutdown' : snapshot.stoppedReason }
      : null),

    dispose() {
      clearPending();
      listeners.clear();
    },
  };
  return Object.freeze(controller);
}

// ---------------------------------------------------------------------------
// 渲染（`h` 由装配处注入；测试里换成元素字面量，读的就是这份数据，不碰 DOM）
// ---------------------------------------------------------------------------

const STYLE = Object.freeze({
  overlay: {
    position: 'fixed',
    inset: '0',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'var(--sh-scrim)',
    // 0039：面板的设置/过滤/归档/历史/查看器 sheet 也抬到了 dialog 层；P6/P12 与它们同层
    // 且排在面板之后，谁后开谁在上面（弹层之间不再互相盖住）。
    zIndex: 'var(--sh-z-dialog, 30)',
  },
  // 退出中遮罩不可点（UI §4.7）：光标也表明"只能等"。
  overlayLocked: { cursor: 'progress' },
  card: {
    width: '440px',
    maxHeight: '80vh',
    display: 'flex',
    flexDirection: 'column',
    background: 'var(--sh-bg-1)',
    color: 'var(--sh-text-1)',
    // 0041：与 DSH 弹层同款——28px 圆角 + elevation-prominent 的 0.5px 描边，卡片不再自写边框。
    border: '0',
    borderRadius: 'var(--sh-radius-panel)',
    boxShadow: 'var(--sh-elevation-prominent)',
    font: 'var(--sh-font-13)',
  },
  cardP12: { width: '420px' },
  head: { padding: '14px 16px 10px', font: 'var(--sh-font-16-strong)' },
  warn: {
    margin: '0 16px 8px',
    padding: '6px 10px',
    borderRadius: '6px',
    background: 'rgba(224,160,42,.14)',
    border: '.5px solid var(--sh-warn)',
    color: 'var(--sh-warn)',
    font: 'var(--sh-font-12)',
  },
  body: { padding: '0 16px 12px', overflow: 'auto', color: 'var(--sh-text-2)', font: 'var(--sh-font-12)' },
  groupTitle: { margin: '10px 0 4px', color: 'var(--sh-text-3)', font: 'var(--sh-font-11)' },
  row: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 0' },
  rowName: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--sh-text-1)' },
  rowEndpoint: { flex: '0 0 auto', color: 'var(--sh-text-3)' },
  badgeAgent: {
    flex: '0 0 auto',
    padding: '0 6px',
    borderRadius: '999px',
    background: 'rgba(76,141,255,.16)',
    color: 'var(--sh-accent)',
    font: 'var(--sh-font-11)',
  },
  badgeFlash: {
    flex: '0 0 auto',
    padding: '0 6px',
    borderRadius: '999px',
    background: 'rgba(224,160,42,.16)',
    color: 'var(--sh-warn)',
    font: 'var(--sh-font-11)',
  },
  danger: {
    margin: '8px 16px 0',
    padding: '8px 10px',
    borderRadius: '6px',
    background: 'rgba(224,74,74,.12)',
    border: '.5px solid var(--sh-danger)',
    color: 'var(--sh-danger)',
    font: 'var(--sh-font-12)',
  },
  foot: { display: 'flex', justifyContent: 'flex-end', gap: '8px', padding: '12px 16px', borderTop: '.5px solid var(--sh-border-1)' },
});

function renderP12(h, snapshot, actions, phase, t = translateZh) {
  const timedOut = phase === SHUTDOWN_PHASE.timeout;
  // U36 B3：启动失败与「主机已停止」共用一张卡，只有标题/副文不同（UI §4.13）。
  const startFailed = snapshot.startFailed === true && !timedOut;
  // 超时与"主机自己报的 shutdown-timeout"是同一件事（§4.3 S4：到点主机也这么收尾）。
  const reason = timedOut || snapshot.stoppedReason === 'shutdown-timeout' ? t('shutdownP12Timeout') : '';
  // UI §4.13：`{code} · {message}` 用等宽位原样放错误码与消息。退出超时由壳自己判断（主机还没
  // 给出错误），所以这里写的是 §4.5 E3 冻结的停止原因 —— 不新造一个 §4.6 之外的宿主错误码。
  const stopReasonOf = () => (timedOut ? 'shutdown-timeout' : (snapshot.stoppedReason === '' ? 'shutdown' : snapshot.stoppedReason));
  const codeLine = timedOut
    ? `${stopReasonOf()} · ${t('shutdownP12Timeout')}`
    : messageOf(snapshot.error);
  return h('div', {
    className: 'sh-quit-overlay sh-p12-overlay',
    // U36 B7：P12 以前**没有** overlay 样式（P6 有），于是它成了 `.dsl-panel` 里的一个普通
    // flex 子项——卡片被挤到内容区右上角。整页浮层必须自己带 fixed 定位，才以视口居中。
    style: STYLE.overlay,
    'data-sh-p12': timedOut ? 'timeout' : 'stopped',
    'data-sh-p12-reason': timedOut ? 'timeout' : (snapshot.stoppedReason ?? ''),
    'data-sh-p12-start-failed': startFailed ? 'true' : undefined,
    'data-sh-p12-code-value': codeLine,
  },
  h('div', { key: 'card', className: 'sh-dialog', role: 'alertdialog', 'aria-label': startFailed ? t('shutdownP12StartTitle') : t('shutdownP12Title'), style: { ...STYLE.card, ...STYLE.cardP12 } },
    h('div', { key: 'icon', style: { textAlign: 'center', padding: '14px 0 0', font: '28px/1' } }, '⚠'),
    h('div', { key: 'title', style: { ...STYLE.head, textAlign: 'center' }, 'data-sh-p12-title': 'true' }, startFailed ? t('shutdownP12StartTitle') : t('shutdownP12Title')),
    h('div', { key: 'body', style: STYLE.body },
      h('div', { key: 'b' }, startFailed ? t('shutdownP12StartBody') : t('shutdownP12Body')),
      reason === '' ? null : h('div', {
        key: 'r',
        'data-sh-p12-reason-text': 'true',
        style: { marginTop: '6px', color: 'var(--sh-text-1)' },
      }, reason),
      // UI §4.13 的 `{code} · {message}` 位：位置常在，值可以是错误码或停止原因。
      h('div', {
        key: 'code',
        'data-sh-p12-code': 'true',
        // 等宽体：错误码和消息要能一眼抄走，不被比例字体揉花。
        style: { marginTop: '8px', padding: '6px 8px', borderRadius: '6px', background: 'var(--sh-bg-2)', font: 'var(--sh-font-12-mono, 12px/18px ui-monospace, monospace)', wordBreak: 'break-all' },
      }, codeLine),
    ),
    h('div', { key: 'foot', style: STYLE.foot },
      typeof actions.retry === 'function'
        ? h('button', { key: 'retry', type: 'button', className: 'sh-btn', 'data-sh-p12-action': 'retry', onClick: () => actions.retry() }, t('retry'))
        : null,
      // [退出] 永远可用（UI §8 状态矩阵 P12 行）：它是应用自己的退出口，不依赖主机。
      h('button', { key: 'exit', type: 'button', className: 'sh-btn', 'data-sh-p12-action': 'exit', onClick: () => actions.dismiss?.() }, t('shutdownP12Exit')),
    ),
  ));
}

/**
 * 画弹层（UI §4.7）。六个状态共用两张卡：P6（`confirm` / `stopping` / `stopping-failed`）
 * 与 P12（`stopped` / `timeout`）。
 *
 * `actions`：`cancel` / `quit` / `retry` / `dismiss`（P12 的 [退出]）。
 */
export function renderShutdownSheet(snapshot, context = {}) {
  const h = typeof context.h === 'function'
    ? context.h
    : (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } });
  const actions = context.actions !== null && typeof context.actions === 'object' ? context.actions : {};
  const t = typeof context.t === 'function' ? context.t : translateZh;
  const phase = snapshot?.phase ?? SHUTDOWN_PHASE.idle;
  if (phase === SHUTDOWN_PHASE.idle) return null;
  if (phase === SHUTDOWN_PHASE.stopped || phase === SHUTDOWN_PHASE.timeout) return renderP12(h, snapshot, actions, phase, t);

  const cut = snapshot.cut ?? cutListOf([]);
  const stopping = phase === SHUTDOWN_PHASE.stopping || phase === SHUTDOWN_PHASE.stoppingFailed;
  const failed = phase === SHUTDOWN_PHASE.stoppingFailed;
  const body = [h('div', { key: 'lead' }, t('shutdownLead'))];

  if (cut.count > 0) {
    body.push(h('div', { key: 'cut-title', style: STYLE.groupTitle }, t('shutdownCutListTitleCount', { count: cut.count })));
    for (const group of cut.groups) {
      body.push(h('div', {
        key: `g:${group.key}`,
        'data-sh-quit-group': group.key,
        style: STYLE.groupTitle,
      }, `${group.project}${t('shellBranchSeparator')}${group.agent === '' ? '—' : group.agent}`));
      for (const row of group.rows) {
        body.push(h('div', {
          key: `r:${group.key}:${row.id}`,
          'data-sh-quit-row': row.id,
          'data-sh-quit-state': row.state,
          'data-sh-quit-opened-by': row.openedBy,
          style: STYLE.row,
        },
        h('span', { key: 'n', style: STYLE.rowName, title: row.name }, row.name),
        h('span', { key: 'e', style: STYLE.rowEndpoint }, row.endpoint),
        row.agentInUse ? h('span', { key: 'a', 'data-sh-quit-agent': row.id, style: STYLE.badgeAgent }, t('shutdownAgentInUse')) : null,
        row.flashing ? h('span', { key: 'f', 'data-sh-quit-flash': row.id, style: STYLE.badgeFlash }, t('shutdownFlashing')) : null));
      }
    }
  } else {
    // 无会话：清单区一行「当前没有会话」，[退出主机] 直接可点（UI §4.7「无会话」）。
    body.push(h('div', { key: 'empty', 'data-sh-quit-empty': 'true', style: { padding: '4px 0' } }, t('shutdownEmpty')));
  }
  if (cut.flashingCount > 0) {
    body.push(h('div', { key: 'flash-note', 'data-sh-quit-flash-note': 'true', style: { marginTop: '8px' } }, t('shutdownFlashingNote')));
  }

  const children = [h('div', { key: 'head', style: STYLE.head }, t('shutdownTitle'))];
  if (cut.agentCount > 0) {
    // F9 步 3：warning 条在标题下、清单上；同一批行打「Agent 在用」徽标。
    children.push(h('div', {
      key: 'warn',
      role: 'status',
      'data-sh-quit-warning': String(cut.agentCount),
      style: STYLE.warn,
    }, t('shutdownAgentWarning', { count: cut.agentCount })));
  }
  children.push(h('div', { key: 'body', style: STYLE.body }, ...body));
  if (failed) {
    // F9 步 4：弹层内 danger 错误条 + 原因；[重试][取消] 并存。
    children.push(h('div', { key: 'error', role: 'alert', 'data-sh-quit-error': 'true', style: STYLE.danger },
      h('div', { key: 't' }, t('shutdownQuitFailed', { name: snapshot.failedName === '' ? t('shutdownSessionFallback') : snapshot.failedName })),
      snapshot.errorLine === '' ? null : h('div', { key: 'r', 'data-sh-quit-error-reason': 'true' }, t('shutdownReason', { line: snapshot.errorLine })),
      // failed 计数来自最后一帧 E2（N11）；非零就写在错误条里，别让人以为只有这一条出错。
      snapshot.failed > 0 ? h('div', { key: 'f', 'data-sh-quit-failed-count': String(snapshot.failed) }, t('shutdownFailedCount', { count: snapshot.failed })) : null));
  }
  children.push(h('div', { key: 'foot', style: STYLE.foot },
    // 退出中弹层不可关闭（UI §4.7）：连 [取消] 也不给，失败态才把它放回来。
    stopping && !failed
      ? null
      : h('button', { key: 'cancel', type: 'button', className: 'sh-btn', 'data-sh-quit-action': 'cancel', onClick: () => actions.cancel?.() }, t('cancel')),
    h('button', {
      key: 'quit',
      type: 'button',
      className: 'sh-btn sh-btn-danger',
      'data-sh-quit-action': failed ? 'retry' : 'quit',
      // 退出中不发第二发：主机对重复调用只回 `alreadyStopping`，按钮再可点就是骗人。
      disabled: stopping && !failed,
      onClick: () => (failed ? actions.retry?.() : actions.quit?.()),
    }, failed ? t('retry') : (stopping ? t('shutdownProgress', { done: snapshot.done, total: snapshot.total }) : t('shellQuitTitle')))));

  return h('div', {
    className: 'sh-quit-overlay',
    'data-sh-quit-sheet': phase,
    'data-sh-quit-entry': snapshot.entry ?? '',
    // 退出中遮罩不可点（UI §4.7）；平时点遮罩 = 取消（UI §4.7「操作」）。
    style: stopping ? { ...STYLE.overlay, ...STYLE.overlayLocked } : STYLE.overlay,
    onClick: (event) => {
      if (stopping) return;
      // 只有点遮罩本体才算取消，点卡片里任何地方都不关。
      if (event?.target !== event?.currentTarget) return;
      actions.cancel?.();
    },
    onKeyDown: (event) => {
      if (stopping || event?.key !== 'Escape') return;
      event.preventDefault?.();
      actions.cancel?.();
    },
  },
  h('div', { key: 'card', className: 'sh-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('shutdownTitle'), style: STYLE.card }, ...children));
}

// ---------------------------------------------------------------------------
// 壳里的那一份：把状态机绑到 P0 的两件事（顶栏 ⏻ 与 P0 只读）
// ---------------------------------------------------------------------------

/**
 * 页面上的单例。`connectionSeam` 就是 `lib/transport.js` 那一份（U23），壳里由面板注入。
 *
 * 窗口 × 与顶栏 ⏻ 进的是**同一个** `model.open`（F9 步 1 / §4.3 S1）：主进程把 × 决定成
 * 「连主机一起关」之后，经 `windowBridge.onWindowEvent` 把同一个入口交过来——所以两处不可能
 * 分叉成"两种关窗"。
 *
 * 为什么不在渲染层自己拼 `host.status`：P0 只读要的是**主机说的**状态，不是壳猜的；
 * 剪断范围也必须是主机的会话投影，否则弹层会数错人。
 */
export function createShutdownSurface({
  connectionSeam = null,
  windowBridge = null,
  onCloseRequest = () => {},
  onWindowCommand = () => {},
} = {}) {
  const kernel = connectionSeam !== null && typeof connectionSeam === 'object'
    && typeof connectionSeam.rpc === 'function' && typeof connectionSeam.events === 'function'
    ? connectionSeam
    : { rpc: async () => ({ ok: false, error: { code: 'host/not-running', message: '主机还没起来，没有可用的连接' } }), events: () => null };
  const model = createShutdownController({ rpc: (action, params) => kernel.rpc(action, params, {}) });
  let unsubscribeHost = null;
  let closing = false;
  // `host.stopped` 之后窗口才关（F9 步 5）；关一次就够，别在每一帧上重复调。
  model.subscribe(() => {
    if (closing) return;
    const request = model.closeRequest();
    if (request === null) return;
    closing = true;
    onCloseRequest(request);
  });

  /** 窗口 × 的「一起关」：进的是与 ⏻ 同一个确认（入口名只决定 `entry` 字段）。 */
  const windowClose = () => {
    model.open({ entry: SHUTDOWN_ENTRY.windowClose });
    return model.getSnapshot();
  };

  return Object.freeze({
    model,

    /** 顶栏 ⏻：`starting` 禁用（F9 步 1），`error/stopped` 直接进 P12。 */
    enter(entry = SHUTDOWN_ENTRY.power) {
      // 启动失败已经停在 P12：再点 ⏻ 不许把「主机启动失败」换成退出确认（码与消息会丢）。
      if (model.getSnapshot().startFailed === true) return model.getSnapshot();
      if (entry === SHUTDOWN_ENTRY.power && model.getSnapshot().hostState === 'starting') return model.getSnapshot();
      return model.open({ entry });
    },

    /** 窗口 × 的入口（主进程序经 `io-workbench:window` 交过来）。 */
    windowClose,

    /**
     * U36 B3：订阅主进程序发来的**启动失败**（`host/start-failed` → P12）。
     *
     * preload 会把已经到的那一帧补发一次，所以订阅晚一拍也拿得到；没有这条通道时
     * 返回空清理函数，行为与之前一致。
     */
    subscribeHostFailure() {
      if (windowBridge === null || typeof windowBridge !== 'object' || typeof windowBridge.onHostFailed !== 'function') {
        return () => {};
      }
      const off = windowBridge.onHostFailed((failure) => {
        model.startFailed(failure ?? null);
      });
      return typeof off === 'function' ? off : () => {};
    },

    /** 订阅主进程序发来的窗口事件（只有一条：窗口 × 决定进 P6）。 */
    subscribeWindow() {
      if (windowBridge === null || typeof windowBridge !== 'object' || typeof windowBridge.onWindowEvent !== 'function') {
        return () => {};
      }
      return windowBridge.onWindowEvent((message) => {
        if (message === null || typeof message !== 'object' || message.action !== 'open-shutdown-confirm') return;
        windowClose();
      });
    },

    /** P12 的 [退出] / P6 收起：只走本机窗口命令，**不**碰主机（关主机只有 `host.shutdown`）。 */
    minimize() {
      onWindowCommand('minimize');
    },

    dismiss() {
      onWindowCommand('close');
    },

    /** 首次可用时问一次主机：`host.status` 的 `sessions` 就是剪断范围的来源（§4.4 A）。 */
    async refresh() {
      const answer = await kernel.rpc(HOST_STATUS_ACTION, {}, {});
      if (answer === null || typeof answer !== 'object' || answer.ok !== true) return model.getSnapshot();
      const value = answer.value !== null && typeof answer.value === 'object' ? answer.value : {};
      const sessions = Array.isArray(value.sessions) ? value.sessions : [];
      model.setSessions(sessions);
      return model.open({ sessions, hostState: textValue(value.host?.state) || null });
    },

    /**
     * 订阅事件面：U33 B2 起**不再自开连接**，改吃壳级总装（`ui/shell-wiring`）转发的同一批帧
     * ——整个壳只允许一条 `/events`（§4.5 规则 2/3）。`source` 是总装（`onConnection` 给基线、
     * `onFrame` 给之后的每一帧）。
     *
     * 首帧 `sessions.reset` 把会话整体交进来（剪断范围的唯一数据源），E1–E3 进状态机，
     * E8 `session.error` 在退出中点亮失败行。
     */
    subscribeEvents(source = null) {
      if (unsubscribeHost !== null) return unsubscribeHost;
      if (source === null || typeof source !== 'object'
        || (typeof source.onFrame !== 'function' && typeof source.onConnection !== 'function')) {
        return () => {};
      }
      const onFrame = (raw) => {
        // U36 缺陷 B6：两个来源形状不同——socket 给 `{data: "JSON 文本"}`，壳级总装已经把
        // 帧解析好直接给 `{type, data}`。原来一律取 `raw.data` 会把总装那条解成内层 data
        // （没有 `type`），于是 host.state=error / host.stopped 永远进不了 P12。
        let frame = null;
        if (raw !== null && typeof raw === 'object' && typeof raw.type === 'string') frame = raw;
        else if (raw !== null && typeof raw === 'object') frame = raw.data ?? raw;
        if (typeof frame === 'string') {
          try {
            frame = JSON.parse(frame);
          } catch {
            return;
          }
        }
        if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return;
        // 每条连接的首帧恒为 reset（§4.5 规则 2）；重连后的 reset 同样是新的剪断范围。
        if (frame.type === RESET_EVENT_NAME) {
          const data = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
          model.setSessions(Array.isArray(data.sessions) ? data.sessions : []);
          return;
        }
        if (frame.type === 'session.error') {
          const data = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
          model.failSession(data.session?.id ?? data.id, data.error ?? null);
          return;
        }
        model.onEvent(frame);
      };
      const offFrame = typeof source.onFrame === 'function' ? source.onFrame(onFrame) : () => {};
      // 晚订阅者（总装已过 reset）由 `onConnection` 的 baseline 补上同一帧。
      const offConnection = typeof source.onConnection === 'function'
        ? source.onConnection((_connection, baseline) => {
          if (baseline !== null && baseline !== undefined) onFrame(baseline);
        })
        : () => {};
      unsubscribeHost = () => {
        offFrame();
        offConnection();
        unsubscribeHost = null;
      };
      return unsubscribeHost;
    },

    dispose() {
      if (unsubscribeHost !== null) unsubscribeHost();
      model.dispose();
    },
  });
}
