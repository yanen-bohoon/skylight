/**
 * 自带 Host 的占用与空闲判定（嵌入式专家方案）。
 *
 * 判据只来自运行期事实，不看启动参数、`openedBy` 或登记时的自报 `kind`：
 * - 本应用窗口：`/events?client=shell` 的活跃连接；
 * - 其他客户端：已登记且**进程仍存活**的 MCP/CLI 令牌，以及进行中的有界操作；
 * - 需要续跑的任务：串口烧录、调试工具在飞工作、未收尾的操作。
 *
 * 显式停止时 `beginStop()` 在**同一拍**里复核占用并关闭新连接闸门；
 * 任何条件变化都返回 `host/occupancy-changed`，由调用方拒绝并留在原窗口。
 */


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
 *   idleGraceMs?: number,
 * }} [options]
 */
export function createHostLiveness({
  isProcessAlive = defaultIsProcessAlive,
  now = Date.now,
  idleGraceMs = 1500,
} = {}) {
  /** token → { clientId, record, lastSeen } */
  const sessions = new Map();
  /** operationId → { token, clientId, startedAt, kind } */
  const operations = new Map();
  let gateClosed = false;
  let lastOccupiedAt = now();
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
    lastOccupiedAt = entry.lastSeen;
    if (isNew) notifyChange();
    return entry;
  }

  function leave(token) {
    if (typeof token === 'string' && sessions.delete(token)) notifyChange();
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
    lastOccupiedAt = now();
    notifyChange();
  }

  function operationEnd(operationId) {
    if (typeof operationId === 'string' && operations.delete(operationId)) notifyChange();
  }

  /**
   * 当前占用快照。纯读、无副作用；`protectedWork` 由组合根提供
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
    const idle = !shellAttached && exclusive && now() - lastOccupiedAt >= idleGraceMs;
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
    lastOccupiedAt = now();
    notifyChange();
  }

  /** 新连接闸门：停止受理后一律拒绝，直到停止失败回滚或进程退出。 */
  function admitsNewConnection() {
    return !gateClosed;
  }

  return Object.freeze({
    touch,
    leave,
    refresh,
    operationBegin,
    operationEnd,
    snapshot,
    beginStop,
    cancelStop,
    onOccupancyChange,
    admitsNewConnection,
    get gateClosed() { return gateClosed; },
    get lastOccupiedAt() { return lastOccupiedAt; },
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
