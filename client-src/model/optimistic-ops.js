// 乐观 UI 的 pending 引擎：纯模型层，不碰 UI、不发请求、不造事件。
//
// 它只回答三个问题，U27/U28/U29/U30/U33 都按同一套答案来画：
//   1. 这次点击还算不算数（同一会话单飞，重复点击拿回在飞那一个，不叠加）；
//   2. 什么时候清 pending（回执与事件先到者清，后到者只做幂等覆盖）；
//   3. 到点该给用户看什么（新建 15s 只是「仍在打开…」，绝不判失败）。
// 界面上的"三件套"、Toast、左竖条由调用方按信号自己画，这里不产生任何文案。
//
// 契约钉子（改任何一条都要先改 U-standalone-host-tech-spec，走 §9.2 的冻结流程）：
// - §4.8 乐观表 8 类收敛成 6 个引擎操作：新建/重试打开/关闭/改名/关主机/清空未分类。归档、
//   历史、日志查看器、设置读取一律不乐观（§9.1 第 4 条 / UI §9.1 第 4 条），`begin` 直接拒。
// - §4.8 配套约束 ①（= §4.1 通则 2 单飞）：同一会话同时只允许 1 个 pending 写，重复 begin
//   返回在飞那一个，不叠加、不多开计时器。
// - §4.8 配套约束 ②：pending 期间该会话从事件里消失（被主机侧关掉）视为成功，清 pending、
//   不提示失败。
// - §4.5 E5/E7/E9/E11/E15 是清 pending 的事件；E4/E8（再开一轮、这一轮失败）不重复清。
// - UI §9.2 超时表：新建 15s 只提示；关闭 30s「关闭未确认」；改名 3s 回滚；关主机 60s 落 P12；
//   清空未分类 10s 恢复。全部走注入的时钟，测试推进假表即可，不 sleep 真实时间。
import { ACTION_NAMES, EVENT_NAMES } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';

/**
 * §4.8 乐观表里"立刻画"的 8 行收敛成 6 个操作（设备区「连接」走 F4 同一乐观路径 = 新建）。
 * 名字就是 `begin` 的 kind，也是 `OPTIMISTIC_TIMEOUTS_MS` 与 `OPTIMISTIC_SIGNAL` 的键。
 */
export const OPTIMISTIC_OP = Object.freeze({
  OPEN: 'open',
  RETRY: 'retry',
  CLOSE: 'close',
  RENAME: 'rename',
  SHUTDOWN: 'shutdown',
  PRUNE: 'prune',
});

/** UI §9.2 / §4.8 的壳侧超时表；测试断言数字时从这里取，不在别处另写字面量。 */
export const OPTIMISTIC_TIMEOUTS_MS = Object.freeze({
  open: 15_000,
  retry: 15_000,
  close: 30_000,
  rename: 3_000,
  shutdown: 60_000,
  prune: 10_000,
});

/**
 * 到点做什么。四档的区别不在措辞，而在"用户还能不能点""谁来兜底"：
 * - `hint`：只亮提示。打开慢是物理事实（§7 R5），15s 判失败等于逼用户重复打开同一个口；
 * - `unconfirmed`：关闭没回音就放开门控，行留在原地标「关闭未确认」（UI §11.3 ⑤）；
 * - `rollback`：改名 3s 没回执就当没改过，恢复原名（§4.8 / UI §11.4 ⑤）；
 * - `timeout`：关主机 60s 兜底由壳落到 P12；引擎只发一次信号，不替壳解锁任何东西；
 * - `restore`：清空未分类没回执就把计数与列表恢复（P7「回滚」）。
 */
export const OPTIMISTIC_TIMEOUT = Object.freeze({
  HINT: 'hint',
  UNCONFIRMED: 'unconfirmed',
  ROLLBACK: 'rollback',
  TIMEOUT: 'timeout',
  RESTORE: 'restore',
});

/**
 * 到点信号的稳定标识。`code` 只给调用方分支与埋点用，**不是**用户可见文案，也**不是**主机
 * 错误码（§4.6 的族表里没有它们，不许当错误码抛给主机或写进界面）。
 * `resolve:false` 表示到点不是"这一轮结束"：只把提示亮起来，pending 继续等主机。
 */
export const OPTIMISTIC_SIGNAL = Object.freeze({
  OPEN_HINT: Object.freeze({ code: 'open-hint', action: OPTIMISTIC_TIMEOUT.HINT, resolve: false }),
  CLOSE_UNCONFIRMED: Object.freeze({ code: 'close-unconfirmed', action: OPTIMISTIC_TIMEOUT.UNCONFIRMED, resolve: true }),
  RENAME_ROLLBACK: Object.freeze({ code: 'rename-rollback', action: OPTIMISTIC_TIMEOUT.ROLLBACK, resolve: true }),
  SHUTDOWN_P12: Object.freeze({ code: 'shutdown-timeout', action: OPTIMISTIC_TIMEOUT.TIMEOUT, resolve: true }),
  PRUNE_RESTORE: Object.freeze({ code: 'prune-restore', action: OPTIMISTIC_TIMEOUT.RESTORE, resolve: true }),
});

const SIGNAL_OF = Object.freeze({
  [OPTIMISTIC_OP.OPEN]: OPTIMISTIC_SIGNAL.OPEN_HINT,
  [OPTIMISTIC_OP.RETRY]: OPTIMISTIC_SIGNAL.OPEN_HINT,
  [OPTIMISTIC_OP.CLOSE]: OPTIMISTIC_SIGNAL.CLOSE_UNCONFIRMED,
  [OPTIMISTIC_OP.RENAME]: OPTIMISTIC_SIGNAL.RENAME_ROLLBACK,
  [OPTIMISTIC_OP.SHUTDOWN]: OPTIMISTIC_SIGNAL.SHUTDOWN_P12,
  [OPTIMISTIC_OP.PRUNE]: OPTIMISTIC_SIGNAL.PRUNE_RESTORE,
});

/**
 * 从冻结族表里取动作名：名字只许住在 `host/protocol.js`（G4），在壳里再写一个字面量就是第
 * 40 个"定义点"。按族 + 后缀挑，不按下标——族表扩容或重排时下标会静默指向另一个动作。
 */
function protocolAction(family, suffix) {
  const name = (ACTION_NAMES[family] ?? []).find(entry => entry.endsWith(suffix));
  if (name === undefined) throw new Error(`optimistic-ops: ${family} has no ${suffix} action in the frozen table (§4.4)`);
  return name;
}

/**
 * 每个 kind 只认一个动作名（§4.4 的动作面）。这一张表就是"乐观范围"的唯一落地点：
 * 归档/历史/日志查看器/设置读取都不在里面，`begin` 不会替它们开一轮 pending。
 * 会话类三个的判据与主机一致（§4.4 B），打开类是 §4.4 C/D 的两个 open。
 *
 * 关主机刻意不写动作名：那一轮按 kind 判重与计超时，引擎从不自己拼关机动作。这是 U29 的
 * `test/shell-shutdown.test.mjs` 定的边界——模型层连那个动作名都不许提（模型层替 agent 关机
 * 正是它要拦的事），调用点只许在 `ui/shutdown.js`。
 */
const ACTION_OF = Object.freeze({
  [OPTIMISTIC_OP.OPEN]: protocolAction('SERIAL', '.open'),
  [OPTIMISTIC_OP.RETRY]: protocolAction('SESSIONS', '.retry'),
  [OPTIMISTIC_OP.CLOSE]: protocolAction('SESSIONS', '.close'),
  [OPTIMISTIC_OP.RENAME]: protocolAction('SESSIONS', '.rename'),
  [OPTIMISTIC_OP.PRUNE]: protocolAction('LOGS', '.prune'),
});

/** `serial.open` 与 `ssh.open` 是同一类乐观操作（§4.8 乐观表里"新建会话"一行）。 */
function actionFits(kind, action) {
  // 关主机不看动作名：引擎不持有那个名字（见上面 ACTION_OF 的说明），"整机只一条"由槽保证。
  if (kind === OPTIMISTIC_OP.SHUTDOWN) return action === '';
  if (kind === OPTIMISTIC_OP.OPEN) return action === ACTION_OF[OPTIMISTIC_OP.OPEN] || action === protocolAction('SSH', '.open');
  return ACTION_OF[kind] === action;
}

/**
 * 单飞按"槽"算，不按目标 id 算：同一会话上 close 与 rename 各有一个槽。判据照抄主机
 * （§4.4 B：`sessions.rename` 与 `close` 单飞、closing 时改名被拒 `session/validation-failed`）；
 * 若强行并成一个槽，用户会先被"关闭中"挡住改名，再吃一次 3s 回滚。
 * `retry` 与"打开中"同槽：T9 是同一 id 的就地重开，错误行必须点得动重试。
 */
const SLOT_OF = Object.freeze({
  [OPTIMISTIC_OP.CLOSE]: OPTIMISTIC_OP.CLOSE,
  [OPTIMISTIC_OP.RENAME]: OPTIMISTIC_OP.RENAME,
  [OPTIMISTIC_OP.OPEN]: OPTIMISTIC_OP.OPEN,
  [OPTIMISTIC_OP.RETRY]: OPTIMISTIC_OP.OPEN,
});

/**
 * `logs.prune` 的乐观对象是项目，不是会话；`uncategorized` 是投影里的项目键（§3.6）。
 * 这里手写常量而不 import 主机模块：generated region 只能依赖 L0 与其它生成区。
 */
export const OPTIMISTIC_PROJECT_KEY = 'uncategorized';

/** `logs.prune` 缺省清未分类（§4.4 E：root token 不传 projectKey 也永不升为 global）。 */
function pruneProjectOf(target) {
  const project = textValue(target.projectKey ?? target.project);
  return project === '' ? OPTIMISTIC_PROJECT_KEY : project;
}

/**
 * 槽键。会话 id 只认主机给的真 id：U26 本地造的行带的是 opId，那不是会话 id，不能占槽。
 * 新建会话还没有 id，只能按端点/分支归一个槽（`fields.slotKey`，由调用方给），
 * 既保证"同一个口连点两次只算一次"，又不会把两次真实的新建摞在一起。
 */
function slotOf(kind, sessionId, project, fields) {
  if (kind === OPTIMISTIC_OP.SHUTDOWN) return 'host';
  if (kind === OPTIMISTIC_OP.PRUNE) return `prune:${project === '' ? OPTIMISTIC_PROJECT_KEY : project}`;
  if (kind === OPTIMISTIC_OP.OPEN && sessionId === '') {
    const hint = textValue(fields.slotKey);
    return hint === '' ? '' : `${OPTIMISTIC_OP.OPEN}:new:${hint}`;
  }
  if (sessionId === '') return '';
  return `${SLOT_OF[kind]}:${sessionId}`;
}

/** 回执成功（ack）：`{ok:true, value}` 信封、裸 `{ok:true}`、`sessions.close` 的 `{closed:true}` 都认。 */
function ackSucceeded(result) {
  if (result === null || typeof result !== 'object') return false;
  if (typeof result.ok === 'boolean') return result.ok === true;
  const value = result.value !== null && typeof result.value === 'object' ? result.value : null;
  if (value === null) return false;
  if (typeof value.ok === 'boolean') return value.ok === true;
  return value.closed === true;
}

/** 失败回执的 error：`{ok:false, error}`、`{error}`，以及 `failure()` 落在 `value.error` 的信封都认。 */
function ackErrorOf(result) {
  const direct = result?.error ?? result?.value?.error;
  if (direct !== null && typeof direct === 'object') return Object.freeze({ ...direct });
  const code = textValue(direct);
  return code === '' ? null : Object.freeze({ code, message: '' });
}

/** 一次事件帧 → 引擎认的那几列。信封只有 `{type, data}`（§4.5）。 */
function eventViewOf(event) {
  if (event === null || typeof event !== 'object') return null;
  const type = typeof event.type === 'string' ? event.type : '';
  if (!EVENT_NAMES.includes(type)) return null;
  const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
  const session = data.session !== null && typeof data.session === 'object' ? data.session : null;
  return Object.freeze({
    type,
    sessionId: textValue(data.id ?? session?.id),
    state: textValue(session?.state),
    project: textValue(data.projectKey),
    // E14 带整棵树：pending 行不在里面，就是已经被主机侧关掉（§4.8 配套约束 ②）。
    listed: Array.isArray(data.sessions)
      ? Object.freeze(data.sessions.map(item => textValue(item?.id)).filter(id => id !== ''))
      : null,
  });
}

export class OptimisticOps {
  #ops = new Map();
  #timers = new Map();
  #listeners = new Set();
  #now;
  #schedule;
  #seq = 0;
  #bootId;

  constructor({ now = () => Date.now(), timers = null, bootId = '' } = {}) {
    if (typeof now !== 'function') throw new TypeError('OptimisticOps needs a clock function');
    this.#now = now;
    // 计时器必须可注入：超时是这一层唯一的时间来源，测试推进假表，绝不真等 15 秒。
    this.#schedule = timers ?? {
      set: (callback, ms) => setTimeout(callback, ms),
      clear: handle => clearTimeout(handle),
    };
    // 会话 id 由主机按运行期分配、重启会重号；opId 带上本次壳运行的前缀与自增序号，才是
    // 全局唯一：同一个端点、同一毫秒连点两次也得到两个不同的 opId（U26 评审 L2 的教训）。
    this.#bootId = textValue(bootId) || Math.random().toString(36).slice(2, 8);
  }

  /**
   * 订阅到点信号（`OPTIMISTIC_SIGNAL` 的一份冻结拷贝 + `opId/kind/sessionId/fields`）。
   * 超时是"时间"推过来的，没有请求可以挂回调，所以信号只能从这里出去。
   */
  watch(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * 开一轮 pending，返回 `{ ok, op, reason }`：
   * - `reason:'unscoped'`：这类操作按 §9.1 第 4 条不乐观（归档/历史/日志/设置/读动作、参数错），
   *   调用方照旧走骨架 + 错误态；
   * - `reason:'busy'`：该槽已有在飞的写，`op` 就是那一个——重复点击不叠加、不另发请求。
   *
   * `target`：`{ action, sessionId?, projectKey?, params?, fields? }`。`params` 是实际发出去的
   * 动作参数（新建会话在 T1 之前没有 sessionId，靠它认领主机回来的 `session.opening`）；
   * `fields` 是调用方要随 pending 带下去的界面数据（改名的新名字、新建的 `slotKey`），
   * 引擎只原样保管，不解释。
   */
  begin(kind, target = {}) {
    const timeoutMs = OPTIMISTIC_TIMEOUTS_MS[kind];
    if (timeoutMs === undefined) return Object.freeze({ ok: false, op: null, reason: 'unscoped' });

    const action = textValue(target.action);
    const sessionId = textValue(target.sessionId);
    // 动作名必须对得上：对不上就是"把不乐观的操作塞进了引擎"，直接拒。
    if (!actionFits(kind, action)) return Object.freeze({ ok: false, op: null, reason: 'unscoped' });

    const project = kind === OPTIMISTIC_OP.PRUNE ? pruneProjectOf(target) : '';
    const fields = target.fields !== null && typeof target.fields === 'object' && !Array.isArray(target.fields)
      ? Object.freeze({ ...target.fields })
      : Object.freeze({});
    const slot = slotOf(kind, sessionId, project, fields);
    if (slot === '') return Object.freeze({ ok: false, op: null, reason: 'unscoped' });

    const params = target.params !== null && typeof target.params === 'object' && !Array.isArray(target.params)
      ? Object.freeze({ ...target.params })
      : null;

    for (const op of [...this.#ops.values()]) {
      if (op.slot !== slot) continue;
      // 重试打开要能顶掉"打开中"（T9 就地重开）；其余一律是重复点击，回到在飞那一个。
      if (kind !== OPTIMISTIC_OP.RETRY && op.kind !== OPTIMISTIC_OP.RETRY) {
        return Object.freeze({ ok: false, op, reason: 'busy' });
      }
      this.#release(op);
    }

    this.#seq += 1;
    const op = Object.freeze({
      opId: `${this.#bootId}-${this.#seq}`,
      kind,
      action,
      sessionId,
      slot,
      project,
      fields,
      // 新建会话在 T1 之前没有会话 id，只能拿发出去的动作名去认领主机的 `session.opening`。
      claimAction: kind === OPTIMISTIC_OP.OPEN && sessionId === '' ? action : '',
      params: params ?? Object.freeze({}),
      beganAt: this.#now(),
      timeoutMs,
    });
    this.#ops.set(op.opId, op);
    this.#timers.set(op.opId, this.#schedule.set(() => this.#expire(op.opId), timeoutMs));
    return Object.freeze({ ok: true, op, reason: '' });
  }

  /** 从冻结族表里取这个 kind 对应的动作名，省得装配处（U33）再抄一遍字面量。 */  static actionOf(kind) {
    return ACTION_OF[kind] ?? '';
  }

  get size() {
    return this.#ops.size;
  }

  has(opId) {
    return this.#ops.has(textValue(opId));
  }

  get(opId) {
    return this.#ops.get(textValue(opId)) ?? null;
  }

  /** 所有在飞的 pending（树一次性把 pill 全画出来）。 */
  pending() {
    return Object.freeze([...this.#ops.values()]);
  }

  /** 某会话上在飞的 pending（界面据此禁用按钮、画 pill）；没有就 null。 */
  pendingOf(sessionId) {
    const id = textValue(sessionId);
    if (id === '') return null;
    for (const op of this.#ops.values()) if (op.sessionId === id) return op;
    return null;
  }

  /**
   * 回执返回。先到者清 pending，成功与失败都清——失败也清，是为了让调用方立刻"原位恢复 +
   * 左竖条 + toast"，而不是把行永远冻在 40% 灰里。失败时回 `error`，界面文案由调用方拼。
   */
  settle(opId, result) {
    const op = this.#ops.get(textValue(opId));
    if (op === undefined) return Object.freeze({ ok: false, reason: 'unknown-op', op: null, error: null });
    this.#release(op);
    if (ackSucceeded(result)) return Object.freeze({ ok: true, reason: '', op, error: null });
    return Object.freeze({ ok: false, reason: 'ack', op, error: ackErrorOf(result) });
  }

  /**
   * 主机的"另一条事实"（一条事件帧）。返回 `{ cleared }`：
   * - `cleared` 是这次被清掉的 pending。回执已经先清过的，这一次返回空数组——这就是
   *   "后到者只做幂等覆盖，不清第二次、不重复回调"；
   * - 不认识的事件、没有 pending、对不上任何一个，也返回空数组，界面照常按事件落地。
   */
  observe(event) {
    const view = eventViewOf(event);
    if (view === null || this.#ops.size === 0) return Object.freeze({ cleared: Object.freeze([]) });
    const cleared = [];
    for (const op of [...this.#ops.values()]) {
      if (!this.#settledBy(op, view)) continue;
      this.#release(op);
      cleared.push(op);
    }
    return Object.freeze({ cleared: Object.freeze(cleared) });
  }

  /**
   * 壳侧直接清掉：回执与事件都没来之前用户做了别的决定（关掉弹层、已看到提示）。
   * 只清记录、不发信号——它没有事实来源，不许被当成"成功"。
   */
  cancel(opId) {
    const op = this.#ops.get(textValue(opId));
    if (op === undefined) return false;
    this.#release(op);
    return true;
  }

  /** 全部清掉（与主机断开时用：没有主机了，pending 不再有意义）。 */
  reset() {
    for (const op of [...this.#ops.values()]) this.#release(op);
  }

  /** 这条事实能不能清掉这个 pending。逐条对 §4.5 的事件语义与 §4.8 的两条配套约束。 */
  #settledBy(op, view) {
    if (op.kind === OPTIMISTIC_OP.SHUTDOWN) return view.type === 'host.stopped';
    if (op.kind === OPTIMISTIC_OP.PRUNE) {
      // E15 带的是项目键；缺了也认（完成即完成，宁可少一次计数刷新）。
      return view.type === 'logs.pruned' && (view.project === '' || view.project === op.project);
    }
    // 会话在 pending 期间从事件里消失 = 被主机侧关掉，视为成功（§4.8 配套约束 ②）；
    // 整机重启是同一件事：`sessions.reset` 之后旧 id 不再存在。
    if (view.type === 'sessions.reset' && op.sessionId !== '') return !view.listed?.includes(op.sessionId);
    // 新建会话还没有会话 id：只有 `session.opening`（T1，主机此刻才分配 id）能认领它。
    if (op.sessionId === '') {
      return view.type === 'session.opening' && view.sessionId !== ''
        && (op.claimAction === '' || op.claimAction === op.action);
    }    if (op.kind === OPTIMISTIC_OP.RENAME) return view.type === 'session.renamed';
    if (view.sessionId !== op.sessionId) return false;
    if (op.kind === OPTIMISTIC_OP.CLOSE) {
      // `session.closed`（T10）是终局；`session.state`（T11）是关闭失败回滚成原状态，这一轮作废、
      // 原因由回执 failure 挂上去；仍在 `closing` 的 state 帧不重复清第二次。
      if (view.type === 'session.closed') return true;
      return view.type === 'session.state' && view.state !== 'closing';
    }
    // 打开中/重试：`session.opened` 是成功，`session.error` 是这一轮的结果，`session.closed` 是消失。
    return view.type === 'session.opened' || view.type === 'session.error' || view.type === 'session.closed';
  }

  #release(op) {
    const handle = this.#timers.get(op.opId);
    if (handle !== undefined) this.#schedule.clear(handle);
    this.#timers.delete(op.opId);
    this.#ops.delete(op.opId);
  }

  /** 到点：发一次信号。`resolve:false` 那一档只亮提示，记录继续在飞、不判失败。 */
  #expire(opId) {
    const op = this.#ops.get(opId);
    if (op === undefined) return;
    this.#timers.delete(opId);
    // 同一轮的通知是"一次性"的（超时只提示一次），所以记在记录上；否则同一轮里
    // 再收到一条对不上的重放事件，会把 15s 的「仍在打开…」再闪一次。
    if (op.notified) return;
    this.#ops.set(opId, Object.freeze({ ...op, notified: true }));
    const signal = Object.freeze({
      ...SIGNAL_OF[op.kind],
      opId: op.opId,
      kind: op.kind,
      sessionId: op.sessionId,
      fields: op.fields,
    });
    if (signal.resolve) this.#ops.delete(opId);
    for (const listener of [...this.#listeners]) listener(signal);
  }
}
