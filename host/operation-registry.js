/**
 * 操作登记表（阶段 1B F2）：请求号 → 进行中/已知终态 + 统一的取消信号与期限。
 *
 * 为什么单独一个模块：分派器（`host/actions.js`）只该决定"什么时候开始一次操作、把哪个
 * 结果记成终态"；"请求号怎么比对、期限计时器什么时候清、外部信号监听什么时候摘" 是同一份
 * 生命周期逻辑，放在这里才能被单测直接数出 `timers/listeners` 归零。
 *
 * 三个硬约束：
 * 1. **单一终态**：一条操作只 `settle()` 一次；重试拿到的是同一个已记录结果，不会重跑。
 * 2. **取消要等驱动确认**：`cancel()` 只是把取消意图记下来并中止信号，登记表仍把这条操作
 *    算作进行中，直到处理器自己返回——"取消请求中"不等于"已取消"。
 * 3. **按操作类别收尾**：`policy: 'finish'`（烧录、关闭主机）只记录取消意图，**不**中止
 *    `signal`；工具在安全点自己决定停不停，绝不粗暴中断写闪存。
 *
 * L3：不 import 任何层（AbortController/setTimeout 都是运行时全局）。
 */

/** 操作类别：`finish` 不因取消/期限中止信号，等驱动器在安全点收尾。 */
export const OPERATION_POLICIES = Object.freeze({
  ABORTABLE: 'abortable',
  FINISH: 'finish',
});

/** `begin()` 的四种结论。 */
export const OPERATION_BEGIN = Object.freeze({
  STARTED: 'started',
  IN_PROGRESS: 'in-progress',
  REPLAY: 'replay',
  MISMATCH: 'mismatch',
});

/** 取消/期限的来源（只进结果的 `details.reason`，不改码）。 */
export const OPERATION_CANCEL_REASONS = Object.freeze({
  CALLER: 'caller',
  DEADLINE: 'deadline',
});

/** 已知终态最多保留多少条 / 多少字符；超过时只留"有过结果"的占位。 */
export const DEFAULT_MAX_RETAINED = 64;
export const DEFAULT_MAX_RETAINED_CHARS = 256 * 1024;

/**
 * 稳定序列化：对象键排序、数组保序、undefined 丢弃（与 JSON.stringify 同口径）。
 * 参数摘要必须对"同一份参数、不同的键顺序"给同一个串，否则重试会被误判成参数变化。
 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/** 一次请求的参数摘要：动作名 + 参数（作用域/身份另由 `owner` 比对）。 */
export function operationDigest(action, params) {
  return stableStringify({ action, params });
}

/**
 * @param {{
 *   now?: () => number,
 *   setTimer?: Function,
 *   clearTimer?: Function,
 *   maxRetained?: number,
 *   maxRetainedChars?: number,
 * }} [options]
 */
export function createOperationRegistry({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  maxRetained = DEFAULT_MAX_RETAINED,
  maxRetainedChars = DEFAULT_MAX_RETAINED_CHARS,
} = {}) {
  /** id → 进行中的操作记录。 */
  const running = new Map();
  /** id → `{owner, digest, result, oversize, at}`（插入序当 LRU；只在调用方给了请求号时登记）。 */
  const retained = new Map();
  /** 无调用方请求号的瞬时操作也保留最近投影（只读 operationOf，不计入 retained 统计/重放）。 */
  const recent = new Map();
  const counters = { timers: 0, listeners: 0 };
  let generated = 0;

  const OPERATION_PHASES = Object.freeze([
    'planned', 'preflight', 'acquiring', 'executing', 'observing', 'releasing',
    'succeeded', 'failed', 'unknown', 'cancelled',
  ]);

  function retainResult(record, result) {
    let oversize = false;
    let stored = result;
    try {
      const text = JSON.stringify(result);
      if (typeof text === 'string' && text.length > maxRetainedChars) {
        oversize = true;
        stored = null;
      }
    } catch {
      // 不能序列化的结果（循环引用等）也就不可能重放：留占位，不让登记表抛。
      oversize = true;
      stored = null;
    }
    retained.set(record.id, {
      owner: record.owner,
      digest: record.digest,
      result: stored,
      oversize,
      at: now(),
      record: snapshotRecord(record),
    });
    while (retained.size > maxRetained) {
      const oldest = retained.keys().next().value;
      if (oldest === undefined) break;
      retained.delete(oldest);
    }
  }

  const UNCERTAIN_DEBUG_CODES = new Set([
    'state_unknown', 'outcome_unknown', 'timeout', 'restore_failed',
    'device/outcome-unknown', 'outcome/unknown',
  ]);
  const CANCELLED_DEBUG_CODES = new Set(['cancelled', 'session/aborted']);
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  /** G4 四轴结果归一化：兼容顶层四轴与 debug 信封（executed 在 error 内、无顶层 outcome）。
   *  结果不确定（state_unknown / timeout / device:outcome-unknown / executed 未知）一律落
   *  outcome:'unknown'（绝不记 failed，也不改写顶层显式 unknown）；retryable 永不自动重试。 */
  function normalizeOperationResult(result) {
    const source = isPlainObject(result) ? result : {};
    const ok = source.ok === true;
    const error = isPlainObject(source.error) ? source.error : {};
    const details = isPlainObject(error.details) ? error.details : {};
    const errorCode = typeof error.code === 'string' && error.code !== '' ? error.code : null;

    // executed：顶层显式值优先；debug 失败信封的 error.executed / error.details.executed；
    // debug 成功（value 已返回）视为已执行；其余无证据时不猜 true。
    const explicitExecuted = typeof source.executed === 'boolean'
      ? source.executed
      : (typeof error.executed === 'boolean'
        ? error.executed
        : (typeof details.executed === 'boolean' ? details.executed : null));

    const explicitOutcome = typeof source.outcome === 'string' && source.outcome !== ''
      ? source.outcome
      : (typeof details.outcome === 'string' && details.outcome !== '' ? details.outcome : null);
    const uncertainCode = UNCERTAIN_DEBUG_CODES.has(errorCode)
      || source.error?.details?.reason === 'outcome_unknown'
      || details.reason === 'outcome_unknown'
      || details.outcomeUnknown === true
      || details.outcome === 'unknown';
    const explicitUnknown = explicitOutcome === 'unknown' || explicitOutcome === 'state_unknown';
    const DETERMINISTIC_DENIAL_CODES = new Set([
      'session/scope-required', 'session/validation-failed', 'session/not-found',
      'host/unauthorized', 'tool/invalid-arguments', 'session/already-active', 'session/conflict',
    ]);
    // debug v2 失败信封形状：error.executed 为布尔（或由 debug 边界产生的错误码，如 permission_denied/invalid_argument）。
    const isDebugShaped = typeof error.executed === 'boolean'
      || isPlainObject(source.value)
      || typeof details.reason === 'string';
    let outcome;
    if (explicitOutcome !== null) {
      outcome = explicitOutcome;
    } else if (DETERMINISTIC_DENIAL_CODES.has(errorCode)) {
      // 明确执行前拒绝（授权/参数/作用域）：outcome 确定未执行。
      outcome = 'not-executed';
    } else if (explicitUnknown || uncertainCode
      || (isDebugShaped && !ok && explicitExecuted === null && errorCode !== null && source.cancelled !== true)) {
      outcome = 'unknown';
    } else if (source.cancelled === true || source.timeout === true || CANCELLED_DEBUG_CODES.has(errorCode)
      || errorCode === 'flash/aborted') {
      outcome = 'not-executed';
    } else {
      outcome = ok ? 'succeeded' : 'failed';
    }

    const executedForVerification = explicitExecuted ?? (ok ? true : null);
    const verification = typeof source.verification === 'string' && source.verification !== ''
      ? source.verification
      : (typeof details.verification === 'string' && details.verification !== ''
        ? details.verification
        : (outcome === 'unknown' ? 'unknown' : (executedForVerification === null ? null : (executedForVerification ? 'unknown' : 'skipped'))));
    const executed = explicitExecuted ?? (ok || outcome === 'unknown' ? true : null);
    // 不确定结果禁止自动重试：即使工具误写 retry.auto=true，operationOf 也不给它续命。
    const retryable = outcome === 'unknown'
      ? false
      : (source.retryable === true || source.retry?.auto === true);
    const next = typeof source.next === 'string' && source.next !== ''
      ? source.next
      : (typeof error.next === 'string' && error.next !== ''
        ? error.next
        : (typeof details.next === 'string' ? details.next : null));
    const deviceRecovery = source.sessionRecovery ?? source.deviceRecovery ?? details.deviceRecovery ?? null;
    const evidenceRefs = Array.isArray(source.evidenceRefs) ? source.evidenceRefs : [];
    return Object.freeze({
      ok,
      code: ok ? null : errorCode,
      executed,
      exitCode: Number.isInteger(source.exitCode) ? source.exitCode : null,
      verification,
      outcome,
      deviceRecovery,
      evidenceRefs,
      retryable,
      next,
    });
  }

  function phaseOfResult(normalized, result) {
    const source = isPlainObject(result) ? result : {};
    if (normalized.outcome === 'unknown') return 'unknown';
    if (source.cancelled === true || source.timeout === true || normalized.outcome === 'cancelled'
      || normalized.code === 'session/aborted' || normalized.code === 'cancelled') return 'cancelled';
    return normalized.ok ? 'succeeded' : 'failed';
  }

  function snapshotRecord(record) {
    return Object.freeze({
      operationId: record.id,
      requestId: record.requestId ?? null,
      projectKey: record.projectKey ?? null,
      devSessionId: record.devSessionId ?? null,
      channelId: record.channelId ?? null,
      runId: record.runId ?? null,
      generation: record.generation ?? null,
      actor: record.actor ?? null,
      authorization: record.authorization === null || record.authorization === undefined
        ? null
        : Object.freeze({ ...record.authorization }),
      impact: Object.freeze([...(record.impact ?? [])]),
      resources: Object.freeze([...(record.resources ?? [])]),
      timeoutMs: record.timeoutMs ?? null,
      deadlineAt: record.deadlineAt ?? null,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt ?? null,
      cancelPolicy: Object.freeze({ ...(record.cancelPolicy ?? {}) }),
      phase: record.phase,
      progress: Object.freeze({ ...(record.progress ?? {}) }),
      waitingReason: record.waitingReason ?? null,
      result: record.result ?? null,
    });
  }

  function start({ id, owner, digest, action, deadlineAt, externalSignal, policy, retain, meta = {} }) {
    const controller = new AbortController();
    const startedAt = now();
    const resolvedDeadline = Number.isFinite(deadlineAt) ? deadlineAt : null;
    const timeoutMs = Number.isInteger(meta.timeoutMs) && meta.timeoutMs >= 0
      ? meta.timeoutMs
      : (resolvedDeadline === null ? null : Math.max(0, resolvedDeadline - startedAt));
    const record = {
      id,
      owner,
      digest,
      action,
      policy,
      retain,
      signal: controller.signal,
      requestId: typeof meta.requestId === 'string' && meta.requestId !== '' ? meta.requestId : null,
      projectKey: typeof meta.projectKey === 'string' && meta.projectKey !== '' ? meta.projectKey : null,
      devSessionId: typeof meta.devSessionId === 'string' && meta.devSessionId !== '' ? meta.devSessionId : null,
      channelId: typeof meta.channelId === 'string' && meta.channelId !== '' ? meta.channelId : null,
      runId: typeof meta.runId === 'string' && meta.runId !== '' ? meta.runId : null,
      generation: Number.isInteger(meta.generation) ? meta.generation : null,
      actor: meta.actor === 'human' || meta.actor === 'agent' ? meta.actor : null,
      authorization: meta.authorization !== null && typeof meta.authorization === 'object'
        ? { ...meta.authorization }
        : null,
      impact: Array.isArray(meta.impact) ? [...meta.impact] : [],
      resources: Array.isArray(meta.resources) ? [...meta.resources] : [],
      timeoutMs,
      startedAt,
      deadlineAt: resolvedDeadline,
      finishedAt: null,
      cancelPolicy: meta.cancelPolicy !== null && typeof meta.cancelPolicy === 'object'
        ? { ...meta.cancelPolicy }
        : { mode: policy === OPERATION_POLICIES.FINISH ? 'finish-at-safepoint' : 'abort-wait', releaseLeaseOnCancel: false },
      phase: OPERATION_PHASES.includes(meta.phase) ? meta.phase : 'preflight',
      progress: meta.progress !== null && typeof meta.progress === 'object' ? { ...meta.progress } : {},
      waitingReason: typeof meta.waitingReason === 'string' && meta.waitingReason !== '' ? meta.waitingReason : null,
      result: null,
      cancelRequested: false,
      cancelReason: null,
      deadlineExceeded: false,
      settled: false,
    };
    let timer = null;
    let listener = null;

    const cleanupDeadline = () => {
      if (timer === null) return;
      clearTimer(timer);
      timer = null;
      counters.timers -= 1;
    };
    const cleanupExternal = () => {
      if (listener === null) return;
      externalSignal?.removeEventListener?.('abort', listener);
      listener = null;
      counters.listeners -= 1;
    };

    /**
     * 取消意图只记一次：先到的原因（调用方取消/期限）就是终态里的 reason。
     * 计时器与外部监听在这里就摘掉——"取消后 observer/listener/timer 回零"不等到驱动返回。
     */
    record.cancel = (reason) => {
      if (record.settled || record.cancelRequested) return;
      record.cancelRequested = true;
      record.cancelReason = reason;
      cleanupDeadline();
      cleanupExternal();
      // finish 类操作只留取消意图：信号不中止，烧录/关闭在安全点收尾。
      if (policy !== OPERATION_POLICIES.FINISH) {
        controller.abort(Object.assign(new Error(`operation ${reason}`), {
          name: 'AbortError',
          code: 'session/aborted',
        }));
      }
    };

    record.setPhase = (phase, patch = {}) => {
      if (record.settled) return false;
      if (!OPERATION_PHASES.includes(phase)) return false;
      record.phase = phase;
      if (patch !== null && typeof patch === 'object') {
        if (patch.progress !== undefined && patch.progress !== null && typeof patch.progress === 'object') {
          record.progress = { ...patch.progress };
        }
        if (patch.waitingReason !== undefined) {
          record.waitingReason = typeof patch.waitingReason === 'string' && patch.waitingReason !== ''
            ? patch.waitingReason
            : null;
        }
      }
      return true;
    };

    record.setAuthorization = (patch) => {
      if (record.settled) return false;
      if (patch === null || typeof patch !== 'object') return false;
      record.authorization = { ...(record.authorization ?? {}), ...patch };
      return true;
    };

    /** 运行期绑定结果（如 debug open 创建会话后才知道 devSessionId/channelId/generation）。 */
    record.setBinding = (patch) => {
      if (record.settled) return false;
      if (patch === null || typeof patch !== 'object') return false;
      if (typeof patch.devSessionId === 'string' && patch.devSessionId !== '') record.devSessionId = patch.devSessionId;
      if (typeof patch.channelId === 'string' && patch.channelId !== '') record.channelId = patch.channelId;
      if (typeof patch.runId === 'string' && patch.runId !== '') record.runId = patch.runId;
      if (Number.isInteger(patch.generation)) record.generation = patch.generation;
      if (Array.isArray(patch.resources)) record.resources = [...patch.resources];
      return true;
    };

    record.settle = (result) => {
      if (record.settled) return;
      record.settled = true;
      record.finishedAt = now();
      record.result = normalizeOperationResult(result);
      record.phase = phaseOfResult(record.result, result);
      cleanupDeadline();
      cleanupExternal();
      running.delete(record.id);
      if (record.retain) {
        retainResult(record, result);
      } else {
        recent.delete(record.id);
        recent.set(record.id, snapshotRecord(record));
        while (recent.size > maxRetained) {
          const oldest = recent.keys().next().value;
          if (oldest === undefined) break;
          recent.delete(oldest);
        }
      }
    };

    if (record.deadlineAt !== null) {
      const delay = Math.max(0, record.deadlineAt - now());
      timer = setTimer(() => {
        timer = null;
        counters.timers -= 1;
        record.deadlineExceeded = true;
        record.cancel(OPERATION_CANCEL_REASONS.DEADLINE);
      }, delay);
      timer?.unref?.();
      counters.timers += 1;
    }

    if (externalSignal !== null && externalSignal !== undefined
      && typeof externalSignal.addEventListener === 'function') {
      listener = () => record.cancel(OPERATION_CANCEL_REASONS.CALLER);
      if (externalSignal.aborted === true) {
        listener = null;
        record.cancel(OPERATION_CANCEL_REASONS.CALLER);
      } else {
        externalSignal.addEventListener('abort', listener, { once: true });
        counters.listeners += 1;
      }
    }

    running.set(id, record);
    return record;
  }

  return Object.freeze({
    /**
     * 开始或查回一条操作。
     *
     * - 没有请求号：每次都是新操作（不登记终态，生成一个仅用于诊断的 id）；
     * - 同号同 owner/摘要：进行中 → `IN_PROGRESS`；已终态 → `REPLAY`（原结果）；
     * - owner 或摘要不同：`MISMATCH`（调用方必须换一个请求号，绝不把别人的结果给它）。
     */
    begin({
      id = null,
      owner = '',
      digest = null,
      action = '',
      deadlineAt = null,
      externalSignal = null,
      policy = OPERATION_POLICIES.ABORTABLE,
      meta = null,
    } = {}) {
      const explicit = typeof id === 'string' && id !== '';
      let key = explicit ? id : '';
      if (!explicit) {
        do { key = `op-${process.pid}-${++generated}`; } while (running.has(key) || retained.has(key));
      }
      if (explicit) {
        const live = running.get(key);
        if (live !== undefined) {
          if (live.owner !== owner || live.digest !== digest) return { kind: OPERATION_BEGIN.MISMATCH };
          return { kind: OPERATION_BEGIN.IN_PROGRESS, operation: live };
        }
        const known = retained.get(key);
        if (known !== undefined) {
          if (known.owner !== owner || known.digest !== digest) return { kind: OPERATION_BEGIN.MISMATCH };
          // LRU：重试也算一次使用。
          retained.delete(key);
          retained.set(key, known);
          return { kind: OPERATION_BEGIN.REPLAY, result: known.oversize ? null : known.result, oversize: known.oversize };
        }
      }
      const operation = start({
        id: key,
        owner,
        digest,
        action,
        deadlineAt,
        externalSignal,
        policy,
        retain: explicit,
        meta: meta !== null && typeof meta === 'object' ? meta : {},
      });
      return { kind: OPERATION_BEGIN.STARTED, operation };
    },

    /** G4：按 operationId 读取当前/已终态操作快照（当前投影的唯一读取口）。 */
    operationOf(operationId) {
      const key = typeof operationId === 'string' && operationId !== '' ? operationId : null;
      if (key === null) return null;
      const live = running.get(key);
      if (live !== undefined) return snapshotRecord(live);
      const known = retained.get(key);
      if (known !== undefined) {
        return known.record ?? snapshotRecord({
          id: key, requestId: null, projectKey: null, devSessionId: null, channelId: null, runId: null,
          generation: null, actor: null, authorization: null, impact: [], resources: [],
          timeoutMs: null, startedAt: known.at, deadlineAt: null, finishedAt: known.at,
          cancelPolicy: {}, phase: known.result?.ok === true ? 'succeeded' : 'failed',
          progress: {}, waitingReason: null, result: null,
        });
      }
      return recent.get(key) ?? null;
    },

    /**
     * 诊断计数：进行中、保留的终态、仍然挂着的计时器/外部信号监听。
     *
     * `excludeActions` 只影响 `active`：宿主自身的状态/停止控制请求不是"受保护任务"，
     * 统计占用时要排除，否则 `host.status` / `host.shutdown` 会把自己算成进行中的工作，
     * 导致占用永不独占、停止永远被自己拒绝。其余调用方不传该选项时行为不变。
     */
    stats({ excludeActions = [] } = {}) {
      const excluded = excludeActions instanceof Set
        ? excludeActions
        : new Set(Array.isArray(excludeActions) ? excludeActions : []);
      let active = 0;
      for (const record of running.values()) {
        if (!excluded.has(record.action)) active += 1;
      }
      return {
        active,
        retained: retained.size,
        timers: counters.timers,
        listeners: counters.listeners,
      };
    },
  });
}
