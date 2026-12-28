/**
 * 自带 Host 的占用与空闲保活判定（嵌入式专家方案）。
 *
 * 判据只来自运行期事实，不看启动参数、`openedBy` 或登记时的自报 `kind`：
 * - 本应用窗口：`/events?client=shell` 的活跃连接；
 * - 其他客户端：已登记且**进程仍存活**的 MCP/CLI 令牌，以及进行中的有界操作；
 * - 需要续跑的任务：串口烧录、调试工具在飞工作、未收尾的操作。
 *
 * 空闲保活（30–60 秒，取 45s）：**无客户端且无活跃任务**（`exclusive` 且无 shell 连接）
 * 时，从进入无占用那一刻起计时；期间窗口/新客户端重新连接会把计时清零并复用原 Host，
 * 不会收到 shutting-down。未关闭的人开会话不算受保护任务，不延长保活。
 *
 * 显式停止时 `beginStop()` 在**同一拍**里复核占用并关闭新连接闸门；
 * 任何条件变化都返回 `host/occupancy-changed`，由调用方拒绝并留在原窗口。
 */

/** 空闲保活时长：无客户端且无活跃任务时，Host 等待多久再自行退出。 */
export const IDLE_KEEP_ALIVE_MS = 45_000;


/** 进程探活：ESRCH = 已退出，EPERM = 还活着但无权发信号，其它错误保守当作活着。 */
export function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * @param {{
 *   isProcessAlive?: (pid: number | null) => boolean,
 *   now?: () => number,
 *   idleKeepAliveMs?: number,
 * }} [options]
 */
export function createHostLiveness({
  isProcessAlive = defaultIsProcessAlive,
  now = Date.now,
  idleKeepAliveMs = IDLE_KEEP_ALIVE_MS,
} = {}) {
  /** token → { clientId, record, lastSeen } */
  const sessions = new Map();
  /** operationId → { token, clientId, startedAt, kind } */
  const operations = new Map();
  let gateClosed = false;
  /**
   * 无占用起始时刻（毫秒）；有 shell 客户端、其他客户端或受保护任务时为 null。
   * 不在构造时起算：慢启动（迁移/服务初始化 >45s）期间尚未可服务，进入 running 时由
   * `markRunning()` 重置起点（或首个无占用 snapshot 起算），保证从可服务起至少保活一整个窗口。
   */
  let unoccupiedSince = null;
  let changeListener = null;

  const alive = (pid) => (Number.isInteger(pid) && pid > 0 ? isProcessAlive(pid) === true : true);

  function signature() {
    const clientKey = [...sessions.entries()]
      .filter(([, entry]) => entry.record === null || alive(entry.record.pid))
      .map(([token, entry]) => `${token}:${entry.record?.kind ?? '?'}`)
      .sort()
      .join(',');
    return `${clientKey}|ops:${operations.size}|gate:${gateClosed ? 1 : 0}`;
  }

  let lastSignature = signature();

  function notifyChange() {
    const next = signature();
    if (next === lastSignature) return;
    lastSignature = next;
    if (typeof changeListener === 'function') changeListener();
  }

  function onOccupancyChange(listener) {
    changeListener = typeof listener === 'function' ? listener : null;
  }

  function touch(token, { clientId = null, record = null } = {}) {
    if (typeof token !== 'string' || token === '') return null;
    const previous = sessions.get(token);
    const entry = {
      clientId: previous?.clientId ?? clientId,
      record: record ?? previous?.record ?? null,
      lastSeen: now(),
    };
    const isNew = previous === undefined;
    sessions.set(token, entry);
    unoccupiedSince = null;
    if (isNew) notifyChange();
    return entry;
  }

  function leave(token) {
    if (typeof token === 'string' && sessions.delete(token)) notifyChange();
  }

  /**
   * 按可信 clientId 回收占用：只清这些注销客户端自己的条目，绝不按 pid 猜删同进程的其他
   * 活跃客户端（同 pid 多令牌是正常场景，如一个 MCP proxy 的多个项目）。
   */
  function forgetClients(clientIds) {
    if (!Array.isArray(clientIds) || clientIds.length === 0) return 0;
    const dropped = new Set(clientIds.filter((id) => Number.isInteger(id)));
    let removed = 0;
    for (const [token, entry] of [...sessions.entries()]) {
      if (!dropped.has(entry.clientId)) continue;
      sessions.delete(token);
      removed += 1;
    }
    if (removed > 0) notifyChange();
    return removed;
  }

  /**
   * 巡检占用变化：客户端进程退出不会主动调用 leave，只能由定时巡检比对签名。
   * 先移除已退出进程的登记，再在签名变化时通知监听者（组合根据此发布 host.state，
   * 让已打开窗口重新拉取 host.status/occupancy 并刷新停止菜单）；纯读场景仍走 snapshot。
   */
  function refresh() {
    let pruned = false;
    for (const [token, entry] of [...sessions.entries()]) {
      if (entry.record !== null && !alive(entry.record.pid)) {
        sessions.delete(token);
        pruned = true;
      }
    }
    const before = lastSignature;
    notifyChange();
    return pruned || lastSignature !== before;
  }

  function operationBegin(operationId, { token = null, clientId = null, kind = 'rpc' } = {}) {
    if (typeof operationId !== 'string' || operationId === '') return;
    operations.set(operationId, { token, clientId, kind, startedAt: now() });
    unoccupiedSince = null;
    notifyChange();
  }

  function operationEnd(operationId) {
    if (typeof operationId === 'string' && operations.delete(operationId)) notifyChange();
  }

  /**
   * 当前占用快照；同时按本次观察刷新空闲保活计时起点（纯投影之外的唯一簿记）：
   * 有占用就清零，进入无占用的第一拍记下 `unoccupiedSince`。`protectedWork` 由组合根提供
   * （`{ flash: boolean, debug: boolean, operations: number, details: string[] }`）。
   */
  function snapshot({ shellAttached = false, protectedWork = null } = {}) {
    const clients = [];
    for (const [token, entry] of sessions) {
      const record = entry.record;
      // 进程已退出 = 不再占用；pid 未知一律保守算占用（"占用情况未知时禁用"）。
      if (record && !alive(record.pid)) continue;
      const active = [...operations.values()].filter((op) => op.token === token).length;
      clients.push({
        kind: record?.kind ?? 'shell',
        pid: record?.pid ?? null,
        clientId: entry.clientId,
        activeOps: active,
        known: record !== null,
      });
    }
    // 没有登记记录但有在飞操作（例如 root CLI 的一次调用）：也算占用。
    for (const op of operations.values()) {
      if (op.token !== null && sessions.has(op.token)) continue;
      clients.push({ kind: 'cli', pid: null, clientId: op.clientId, activeOps: 1, known: false });
    }

    const work = protectedWork ?? { flash: false, debug: false, operations: 0, details: [] };
    const tasks = [];
    if (work.flash) tasks.push('烧录进行中');
    if (work.debug) tasks.push('调试任务进行中');
    if (work.operations > 0) tasks.push(`有 ${work.operations} 个进行中的操作`);
    for (const detail of work.details ?? []) if (!tasks.includes(detail)) tasks.push(detail);

    const reasons = [];
    if (clients.length > 0) {
      const kinds = [...new Set(clients.map((item) => item.kind))].join('/');
      reasons.push(`仍有 ${clients.length} 个其他客户端连接（${kinds}）`);
    }
    if (tasks.length > 0) reasons.push(tasks.join('、'));
    if (gateClosed) reasons.push('主机正在停止');

    const exclusive = clients.length === 0 && tasks.length === 0;
    const occupied = shellAttached || !exclusive;
    if (occupied) {
      unoccupiedSince = null;
    } else if (unoccupiedSince === null) {
      unoccupiedSince = now();
    }
    const idle = !occupied && unoccupiedSince !== null && now() - unoccupiedSince >= idleKeepAliveMs;
    return Object.freeze({
      shellAttached,
      clients,
      tasks,
      reasons,
      exclusive,
      idle,
      canStop: exclusive && !gateClosed,
      canIdleExit: idle && !gateClosed,
    });
  }

  /**
   * 原子复核占用并关上新连接闸门。检查与置位在同一同步调用里完成，
   * 因此不存在「复核通过后新连接抢入」的窗口。
   */
  function beginStop(context) {
    if (gateClosed) {
      return { ok: false, code: 'shutting-down', message: '主机正在停止', snapshot: snapshot(context) };
    }
    const current = snapshot(context);
    if (!current.exclusive) {
      return {
        ok: false,
        code: 'host/human-only',
        message: current.reasons.join('；') || '占用情况未知',
        snapshot: current,
      };
    }
    gateClosed = true;
    notifyChange();
    // 置位后再复核一次：同步调用期间没有别的 JS 能插入，这里只是对不变量做自检。
    const after = snapshot(context);
    if (!after.exclusive) {
      gateClosed = false;
      notifyChange();
      return { ok: false, code: 'host/human-only', message: after.reasons.join('；'), snapshot: after };
    }
    return { ok: true, snapshot: after };
  }

  function cancelStop() {
    gateClosed = false;
    unoccupiedSince = now();
    notifyChange();
  }

  /** 进入可服务（running）状态：从此刻起算空闲保活，覆盖慢启动超过保活时长的场景。 */
  function markRunning() {
    unoccupiedSince = now();
  }

  /** 新连接闸门：停止受理后一律拒绝，直到停止失败回滚或进程退出。 */
  function admitsNewConnection() {
    return !gateClosed;
  }

  return Object.freeze({
    touch,
    leave,
    forgetClients,
    refresh,
    operationBegin,
    operationEnd,
    snapshot,
    beginStop,
    cancelStop,
    markRunning,
    onOccupancyChange,
    admitsNewConnection,
    get gateClosed() { return gateClosed; },
    get idleSince() { return unoccupiedSince; },
    get idleKeepAliveMs() { return idleKeepAliveMs; },
  });
}

import { GLOBAL_SCOPE } from './project-scope.js';

/**
 * 把会话服务 + 调试服务 + 操作注册表汇总成"需要续跑的任务"投影。
 * 只读，不修改任何服务。
 */
export function protectedWorkOf({ sessions = null, debug = null, operations = null, scope = GLOBAL_SCOPE } = {}) {
  const listed = typeof sessions?.listSessions === 'function' ? sessions.listSessions({ scope }) : [];
  let flash = false;
  for (const entry of Array.isArray(listed) ? listed : []) {
    if (entry?.presence === 'suspended' || entry?.state === 'flashing') {
      flash = true;
      break;
    }
  }
  const debugStats = typeof debug?.stats === 'function' ? debug.stats() : null;
  // 只有进行中的追踪/实验/打开动作算需要续跑；闲置调试会话不永久留住 Host。
  const debugActive = (debugStats?.traces ?? 0) > 0
    || (debugStats?.experiments ?? 0) > 0
    || debugStats?.opening === true;
  const activeOps = typeof operations?.stats === 'function' ? operations.stats().active ?? 0 : 0;
  return {
    flash,
    debug: debugActive,
    operations: activeOps,
    details: [],
  };
}
