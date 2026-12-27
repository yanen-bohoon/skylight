/**
 * 调试会话的内部模型（五工具共享）：一个会话绑定 Device / Endpoint / Run，带代次、状态机、
 * 单条在途命令、取消/超时、只结束一次、进度游标与紧凑摘要。
 *
 * 为什么不在这一批新增 `SESSION_KINDS.DEBUG` / `source:"debug"` / `debug/` 错误族：
 * 那些都是冻结面（会话投影、日志 `s` 字段、审计白名单、错误前缀表），正式设计要求
 * 先评审再动。本模块因此只做**内部对象**：会话的生命周期与数据边界都在这里，日志
 * 仍走既有设备摘要（`devices.state` 的六轴），不落第二套日志、不开流、不加 DOM。
 *
 * 取消链复用 F2：`run()` 接受分派器给的 `signal`/`deadlineAt`，取消意图先记录，
 * 由适配器在安全点确认；终态信封复用 `operation-result.js` 的 `cancelledResult` /
 * `deadlineExceededResult`，不新造码族。
 *
 * 适配器契约（同一条接口给五工具真实 OpenOCD 适配器与测试假适配器）：
 *
 * ```text
 * request({ method, params, id, signal, timeoutMs }) → Promise<{ ok, value?, error? }>
 * close()                                            → Promise<void>
 * stats()                                            → { timers, listeners, processes, ... }
 * ```
 *
 * 适配器必须响应 `signal` 中止并在返回前摘掉自己的计时器/监听；会话不替它 kill
 * 进程，只负责在 `close()` 时调用适配器的 `close()`（进程归属由适配器自己守）。
 *
 * L0：只 import `operation-result.js`。
 */

import { cancelledResult, failure } from './operation-result.js';
import { channelAxesOf, devSessionStateAfterChannel } from './session-state.js';

export const DEBUG_SESSION_STATES = Object.freeze(['open', 'closing', 'closed', 'isolated']);
export const DEBUG_COMMAND_STATES = Object.freeze(['running', 'succeeded', 'failed', 'cancelled']);

/** 事件/详情上限按设计建议（最新状态 1 份 + 最近 16 条摘要，单条 ≤4 KiB）取更轻的一档。 */
export const DEBUG_MAX_ENTRIES = 16;
export const DEBUG_ENTRY_NOTE_MAX_CHARS = 512;
export const DEBUG_MAX_STEPS = 32;
/** 正常关闭预算（设计 §8：关闭目标 3 秒）；超时进入隔离态，不宣布空闲。 */
export const DEBUG_CLOSE_TIMEOUT_MS = 3000;

function assertText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${label} 必须是非空字符串`);
  return value.trim();
}

function boundedNote(value) {
  if (typeof value !== 'string' || value === '') return null;
  return value.length <= DEBUG_ENTRY_NOTE_MAX_CHARS ? value : `${value.slice(0, DEBUG_ENTRY_NOTE_MAX_CHARS)}…`;
}

/**
 * 一次调试会话。
 *
 * 状态机 open → closing → closed|isolated；命令级状态是 `running → succeeded|failed|cancelled`。
 * 同一时刻只允许一条在途命令（控制队列串行），`close()` 先取消在途命令再释放适配器；
 * 关闭等待有上限（默认 3s），超时或适配器关闭失败进入 `isolated`，由服务层如实透出，
 * 不把隔离态伪装成 idle/closed。
 */
export class DebugSession {
  #sessionId;
  #projectKey;
  #deviceId;
  #endpointId;
  #endpointGeneration;
  #runId;
  #generation;
  #source;
  #adapter;
  #now;
  #maxEntries;
  #setTimer;
  #clearTimer;
  #closeTimeoutMs;

  #state = 'open';
  #openedAt;
  #closedAt = null;
  #closeReason = null;
  #entries = [];
  #nextCursor = 1;
  #dropped = 0;

  #current = null;
  #lastCommand = null;
  #closePromise = null;
  #sequence = 0;
  #counters = { commands: 0, succeeded: 0, cancelled: 0, failed: 0 };
  #timers = 0;
  #listeners = 0;

  /**
   * @param {{
   *   sessionId: string,
   *   projectKey: string,
   *   deviceId: string,
   *   endpointId?: string | null,
   *   endpointGeneration?: number | null,
   *   runId?: string | null,
   *   generation?: number,
   *   source?: string,
   *   adapter: object,
   *   now?: () => number,
   *   maxEntries?: number,
   * }} options
   */
  constructor({
    sessionId,
    projectKey,
    deviceId,
    endpointId = null,
    endpointGeneration = null,
    runId = null,
    generation = 1,
    source = 'simulated',
    adapter,
    now = Date.now,
    maxEntries = DEBUG_MAX_ENTRIES,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    closeTimeoutMs = DEBUG_CLOSE_TIMEOUT_MS,
  } = {}) {
    this.#sessionId = assertText(sessionId, 'sessionId');
    this.#projectKey = assertText(projectKey, 'projectKey');
    this.#deviceId = assertText(deviceId, 'deviceId');
    this.#endpointId = endpointId === null ? null : assertText(endpointId, 'endpointId');
    this.#endpointGeneration = Number.isInteger(endpointGeneration) ? endpointGeneration : null;
    this.#runId = runId === null ? null : assertText(runId, 'runId');
    this.#generation = Number.isInteger(generation) && generation >= 0 ? generation : 1;
    this.#source = assertText(source, 'source');
    if (adapter === null || typeof adapter !== 'object'
      || typeof adapter.request !== 'function' || typeof adapter.close !== 'function') {
      throw new TypeError('DebugSession 需要带 request()/close() 的适配器');
    }
    if (typeof now !== 'function') throw new TypeError('DebugSession now 必须是函数');
    if (typeof setTimer !== 'function' || typeof clearTimer !== 'function') throw new TypeError('DebugSession 需要 setTimer/clearTimer');
    if (!Number.isInteger(closeTimeoutMs) || closeTimeoutMs <= 0) throw new TypeError('DebugSession closeTimeoutMs 必须是正整数');
    this.#adapter = adapter;
    this.#now = now;
    this.#maxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEBUG_MAX_ENTRIES;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#closeTimeoutMs = closeTimeoutMs;
    this.#openedAt = now();
  }

  get state() {
    return this.#state;
  }

  get sessionId() {
    return this.#sessionId;
  }

  /** 会话在 Channel 注册表/投影里的只读公开面（不暴露适配器句柄或宿主路径）。 */
  getInfo() {
    const axes = this.getChannelAxes();
    return {
      id: this.#sessionId,
      sessionType: 'debug',
      state: this.#state,
      channelState: axes.state,
      reachability: axes.reachability,
      generation: this.#generation,
    };
  }

  getState() {
    return this.#state;
  }

  get generation() {
    return this.#generation;
  }

  /** 独立 Channel 轴：debug isolated 只属于本通道，绝不下传 DevSession.state。 */
  getChannelAxes() {
    return { ...channelAxesOf('debug', this.#state), generation: this.#generation };
  }

  /** 给定 DevSession 当前生命周期，返回通道状态不会改变它的可执行判定。 */
  devSessionStateAfter(currentDevSessionState) {
    return devSessionStateAfterChannel('debug', this.#state, currentDevSessionState);
  }

  /**
   * 跑一条受控的模拟命令：逐步骤请求适配器，每步记一条带游标的进度摘要。
   * 取消/期限/关闭都会让循环在下一步前停下；返回的终态只结算一次。
   *
   * @param {{
   *   operationId?: string | null,
   *   steps?: number,
   *   intervalMs?: number,
   *   signal?: AbortSignal | null,
   *   deadlineAt?: number | null,
   * }} [options]
   */
  async run({
    operationId = null,
    steps = 4,
    intervalMs = 40,
    signal = null,
    deadlineAt = null,
    onProgress = null,
  } = {}) {
    const guard = this.#guardCommand();
    if (guard !== null) return guard;
    if (!Number.isInteger(steps) || steps < 1 || steps > DEBUG_MAX_STEPS) {
      return failure('session/validation-failed', `steps 必须是 1–${DEBUG_MAX_STEPS} 的整数`);
    }
    if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 1000) {
      return failure('session/validation-failed', 'intervalMs 必须是 0–1000 的整数');
    }

    const current = this.#beginCommand({ operationId, steps });
    const detach = this.#watchExternal(signal, current);
    // 期限计时器由分派器/操作登记表持有，本层不再造第二个：deadlineAt 只用于摘要/测试断言。
    void deadlineAt;

    let terminal = null;
    try {
      for (let step = 1; step <= steps; step += 1) {
        if (current.cancelled) break;
        const reply = await this.#adapter.request({
          id: `${this.#sessionId}:${current.sequence}:${step}`,
          operationId: current.operationId ?? undefined,
          method: 'step',
          params: { step, steps, sessionId: this.#sessionId, intervalMs },
          signal: current.controller.signal,
          timeoutMs: Math.max(250, intervalMs * 4),
          latencyMs: intervalMs,
        });
        if (current.cancelled) break;
        if (reply === null || typeof reply !== 'object' || reply.ok !== true) {
          terminal = reply !== null && typeof reply === 'object' && reply.ok === false
            ? reply
            : failure('device/outcome-unknown', '调试适配器没有给出结果信封', { details: { reason: 'adapter-shape' } });
          break;
        }
        current.step = step;
        this.#record({ operationId: current.operationId, phase: 'progress', step, steps });
        if (typeof onProgress === 'function') {
          try {
            onProgress({ operationId: current.operationId, step, steps });
          } catch {
            // 进度回调失败不能中断命令；服务层自己记录错误。
          }
        }
      }
      if (terminal === null) {
        terminal = current.cancelled
          ? cancelledResult({ operationId: current.operationId ?? undefined, reason: current.cancelReason ?? 'caller' })
          : {
            ok: true,
            simulated: this.#source === 'simulated',
            value: {
              sessionId: this.#sessionId,
              operationId: current.operationId,
              completed: true,
              step: current.step,
              steps,
              simulated: this.#source === 'simulated',
            },
          };
      }
    } catch (error) {
      // 适配器抛异常是适配器契约被破坏；按既有族报"结果未知"，不让它冒充 host/internal。
      terminal = failure('device/outcome-unknown', '调试适配器异常结束', {
        details: { reason: 'adapter-threw', cause: error instanceof Error ? error.name : 'unknown' },
      });
    } finally {
      detach();
      this.#settleCommand(current, terminal);
    }
    return terminal;
  }

  /**
   * 跑一条单命令（D4 真实适配器用）：`open`/`probe`/`status` 这类一次请求一次回包的
   * 操作也走同一套状态机——单在途、取消、期限、closeOnce、进度游标与摘要都不另写一份。
   * 适配器仍只看到 `request({ method, params, id, signal, timeoutMs })`。
   *
   * @param {{
   *   method?: string,
   *   params?: object,
   *   operationId?: string | null,
   *   signal?: AbortSignal | null,
   *   deadlineAt?: number | null,
   *   timeoutMs?: number | null,
   * }} [options]
   */
  async execute({
    method = '',
    params = {},
    operationId = null,
    signal = null,
    deadlineAt = null,
    timeoutMs = null,
  } = {}) {
    const guard = this.#guardCommand();
    if (guard !== null) return guard;
    const name = typeof method === 'string' ? method.trim() : '';
    if (name === '' || name.length > 64) {
      return failure('session/validation-failed', 'method 必须是非空字符串（至多 64 字符）');
    }
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      return failure('session/validation-failed', 'params 必须是对象');
    }
    const current = this.#beginCommand({ operationId, steps: 1 });
    const detach = this.#watchExternal(signal, current);
    // 同 run()：期限由分派器持有；本层只把它留在摘要语义里。
    void deadlineAt;
    let terminal = null;
    try {
      const reply = await this.#adapter.request({
        id: `${this.#sessionId}:${current.sequence}:${name}`,
        operationId: current.operationId ?? undefined,
        method: name,
        params,
        signal: current.controller.signal,
        ...Number.isInteger(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {},
      });
      if (current.cancelled) {
        const cancelled = cancelledResult({
          operationId: current.operationId ?? undefined,
          reason: current.cancelReason ?? 'caller',
        });
        const adapterDetails = reply !== null && typeof reply === 'object' && reply.ok === false
          && reply.error?.details !== null && typeof reply.error?.details === 'object'
          ? reply.error.details
          : null;
        // 取消意图由调用方给出，但适配器在安全点返回的采集/恢复事实（restore 未确认、
        // captureStatus 等）不能丢掉，否则服务层会把恢复失败误读成普通取消。
        terminal = adapterDetails === null ? cancelled : {
          ...cancelled,
          error: {
            ...cancelled.error,
            details: {
              ...adapterDetails,
              ...(cancelled.error?.details ?? {}),
              ...adapterDetails.reason === undefined ? {} : { cancelCause: adapterDetails.reason },
              ...adapterDetails.reason === undefined ? {} : { reason: adapterDetails.reason },
            },
          },
        };
      } else if (reply === null || typeof reply !== 'object' || typeof reply.ok !== 'boolean') {
        terminal = failure('device/outcome-unknown', '调试适配器没有给出结果信封', {
          details: { reason: 'adapter-shape' },
        });
      } else {
        current.step = 1;
        this.#record({ operationId: current.operationId, phase: 'progress', step: 1, steps: 1 });
        if (reply.ok === true) {
          const value = reply.value !== null && typeof reply.value === 'object' && !Array.isArray(reply.value)
            ? reply.value
            : {};
          terminal = {
            ...reply,
            value: {
              ...value,
              sessionId: this.#sessionId,
              ...current.operationId === null ? {} : { operationId: current.operationId },
              completed: true,
            },
          };
        } else {
          terminal = current.operationId === null
            ? reply
            : {
              ...reply,
              error: {
                ...reply.error,
                details: { ...(reply.error?.details ?? {}), operationId: current.operationId },
              },
            };
        }
      }
    } catch (error) {
      terminal = failure('device/outcome-unknown', '调试适配器异常结束', {
        details: { reason: 'adapter-threw', cause: error instanceof Error ? error.name : 'unknown' },
      });
    } finally {
      detach();
      this.#settleCommand(current, terminal);
    }
    return terminal;
  }

  /** 状态/在途统一守卫：隔离态先于 closed 判断，避免把"需重启 Host"说成普通关闭。 */
  #guardCommand() {
    if (this.#state === 'isolated') {
      return failure('device/outcome-unknown', '调试会话处于隔离态，不能再发起命令', {
        details: {
          sessionId: this.#sessionId,
          reason: this.#closeReason ?? 'isolated',
          restartRequired: true,
          recovery: 'restart-host',
        },
      });
    }
    if (this.#state !== 'open') {
      return failure('session/closed', '调试会话已关闭，不能再发起命令', { details: { sessionId: this.#sessionId } });
    }
    if (this.#current !== null) {
      return failure('device/busy', '调试会话已有在途命令', {
        details: { reason: 'command-in-flight', operationId: this.#current.operationId ?? null },
      });
    }
    return null;
  }

  #beginCommand({ operationId, steps }) {
    const current = {
      sequence: ++this.#sequence,
      operationId: typeof operationId === 'string' && operationId !== '' ? operationId : null,
      state: 'running',
      step: 0,
      steps,
      startedAt: this.#now(),
      endedAt: null,
      cancelReason: null,
      cancelled: false,
      settled: false,
      result: null,
      controller: new AbortController(),
      done: null,
      resolveDone: null,
    };
    current.done = new Promise((resolve) => { current.resolveDone = resolve; });
    this.#current = current;
    this.#counters.commands += 1;
    this.#record({ operationId: current.operationId, phase: 'started', step: 0, steps });
    return current;
  }

  /** F2：调用方的 signal/期限由分派器给；这里只记录取消意图并中止适配器请求。 */
  #watchExternal(signal, current) {
    if (signal === null || signal === undefined || typeof signal.addEventListener !== 'function') {
      return () => {};
    }
    const onExternalAbort = (reason) => {
      this.cancel({ reason, operationId: current.operationId });
    };
    if (signal.aborted === true) {
      onExternalAbort('caller');
      return () => {};
    }
    const listener = () => onExternalAbort('caller');
    signal.addEventListener('abort', listener, { once: true });
    this.#listeners += 1;
    return () => {
      signal.removeEventListener?.('abort', listener);
      this.#listeners -= 1;
    };
  }

  /** 只结算一次：成功/失败/取消都在这里落终态、写游标、resolve 在途 Promise。 */
  #settleCommand(current, terminal) {
    if (current.settled) return;
    current.settled = true;
    current.state = terminal?.ok === true
      ? 'succeeded'
      : current.cancelled || terminal?.cancelled === true || terminal?.timeout === true ? 'cancelled' : 'failed';
    current.endedAt = this.#now();
    current.result = terminal;
    this.#counters[current.state === 'succeeded' ? 'succeeded' : current.state === 'cancelled' ? 'cancelled' : 'failed'] += 1;
    this.#record({
      operationId: current.operationId,
      phase: current.state,
      step: current.step,
      steps: current.steps,
      note: terminal?.ok === false ? terminal?.error?.code ?? null : null,
    });
    this.#lastCommand = {
      sequence: current.sequence,
      operationId: current.operationId,
      state: current.state,
      step: current.step,
      steps: current.steps,
      startedAt: current.startedAt,
      endedAt: current.endedAt,
      cancelReason: current.cancelReason,
    };
    this.#current = null;
    current.resolveDone(current);
  }

  /**
   * 取消在途命令（幂等）。取消只是意图：适配器在安全点确认后 `run()` 才返回取消终态。
   * @param {{ reason?: string, operationId?: string | null }} [options]
   */
  cancel({ reason = 'caller', operationId = null } = {}) {
    if (this.#state === 'closed' || this.#state === 'isolated') {
      return { cancelled: false, reason: this.#state === 'isolated' ? 'session-isolated' : 'session-closed' };
    }
    const current = this.#current;
    if (current === null || current.settled) return { cancelled: false, reason: 'no-command' };
    if (typeof operationId === 'string' && operationId !== '' && current.operationId !== operationId) {
      return { cancelled: false, reason: 'operation-mismatch', operationId: current.operationId };
    }
    if (current.cancelled) return { cancelled: true, alreadyRequested: true, operationId: current.operationId, reason: current.cancelReason };
    current.cancelled = true;
    current.cancelReason = typeof reason === 'string' && reason !== '' ? reason : 'caller';
    this.#record({ operationId: current.operationId, phase: 'cancel-requested', step: current.step, steps: current.steps, note: current.cancelReason });
    try {
      current.controller.abort(Object.assign(new Error(`debug command ${current.cancelReason}`), {
        name: 'AbortError',
        code: 'session/aborted',
      }));
    } catch {
      // AbortController.abort 在旧运行时不接受 reason；意图已经记下。
    }
    return { cancelled: true, operationId: current.operationId, reason: current.cancelReason };
  }

  /**
   * 关闭流程的“停新工作→取消并等待在途命令”步骤：先发取消意图，再在给定期限内
   * 等当前命令按安全点返回（包含适配器自己的恢复清理）。不关闭适配器，让上层还能
   * 在进程仍存活时移除自有断点/观察点并读回核验。
   *
   * @param {{ reason?: string, timeoutMs?: number }} [options]
   */
  async cancelAndWait({ reason = 'caller', timeoutMs = DEBUG_CLOSE_TIMEOUT_MS } = {}) {
    if (this.#state === 'closed' || this.#state === 'isolated') return { idle: true, state: this.#state };
    const current = this.#current;
    if (current === null) return { idle: true, state: this.#state };
    this.cancel({ reason, operationId: current.operationId });
    const limit = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEBUG_CLOSE_TIMEOUT_MS;
    const waited = await this.#waitFor(current.done, limit);
    return waited.timedOut === true
      ? { idle: false, timedOut: true, state: this.#state, operationId: current.operationId ?? null }
      : { idle: true, state: this.#state, operationId: current.operationId ?? null };
  }

  /**
   * 关闭会话：取消在途命令 → 等它按安全点收尾 → 关适配器 → 记终态。
   * 只结束一次；再次关闭返回同一份摘要（`alreadyClosed:true`）。
   *
   * @param {{ reason?: string }} [options]
   */
  async close({ reason = 'caller' } = {}) {
    if (this.#state === 'closed') {
      return { ok: true, closed: true, alreadyClosed: true, summary: this.summary() };
    }
    if (this.#state === 'isolated') {
      return { ok: false, closed: false, isolated: true, alreadyClosed: true, reason: this.#closeReason, summary: this.summary() };
    }
    // 并发关闭只跑一份收尾：第二次调用拿到同一个 Promise（F5 closeOnce 口径）。
    if (this.#closePromise !== null) return this.#closePromise;
    this.#state = 'closing';
    this.#closeReason = typeof reason === 'string' && reason !== '' ? reason : 'caller';
    this.#closePromise = (async () => {
      const started = this.#now();
      const remaining = () => Math.max(0, this.#closeTimeoutMs - (this.#now() - started));
      let failureReason = null;
      const current = this.#current;
      if (current !== null) {
        this.cancel({ reason: 'close', operationId: current.operationId });
        const waited = await this.#waitFor(current.done, remaining());
        if (waited.timedOut === true) failureReason = 'close-timeout';
      }
      if (failureReason === null) {
        const closed = await this.#waitFor(Promise.resolve().then(() => this.#adapter.close()), remaining());
        if (closed.timedOut === true) failureReason = 'close-timeout';
        else if (closed.error !== undefined) failureReason = 'close-failed';
        else if (closed.value !== null && typeof closed.value === 'object' && closed.value.ok === false) {
          failureReason = typeof closed.value.reason === 'string' && closed.value.reason !== ''
            ? closed.value.reason
            : 'close-failed';
        }
      }
      if (failureReason !== null) {
        this.#state = 'isolated';
        this.#closeReason = failureReason;
        this.#closedAt = this.#now();
        this.#record({ phase: 'isolated', operationId: null, note: failureReason });
        return { ok: false, closed: false, isolated: true, reason: failureReason, summary: this.summary() };
      }
      this.#state = 'closed';
      this.#closedAt = this.#now();
      this.#record({ phase: 'closed', operationId: null, note: this.#closeReason });
      return { ok: true, closed: true, alreadyClosed: false, summary: this.summary() };
    })();
    return this.#closePromise;
  }

  /**
   * 有界等待：到点回 `{timedOut:true}`，正常回 `{timedOut:false,value|error}`。
   * 计时器在两条路径上都会摘掉，close 后 stats.timers 归零。
   */
  #waitFor(promise, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          this.#clearTimer(timer);
          timer = null;
          this.#timers -= 1;
        }
        resolve(result);
      };
      timer = this.#setTimer(() => finish({ timedOut: true }), timeoutMs);
      this.#timers += 1;
      Promise.resolve(promise).then(
        (value) => finish({ timedOut: false, value }),
        (error) => finish({ timedOut: false, error: error ?? new Error('close failed') }),
      );
    });
  }

  /** 按游标读紧凑进度摘要。游标是绝对序号；环形缓冲溢出时 `dropped` 只增不回退。 */
  read({ cursor = 0, maxEntries = this.#maxEntries } = {}) {
    const from = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? Math.min(maxEntries, this.#maxEntries) : this.#maxEntries;
    const entries = this.#entries.filter((entry) => entry.cursor > from).slice(0, limit);
    return {
      entries: entries.map((entry) => ({ ...entry })),
      nextCursor: entries.length > 0 ? entries.at(-1).cursor + 1 : this.#nextCursor,
      earliestCursor: this.#entries.length > 0 ? this.#entries[0].cursor : this.#nextCursor,
      dropped: this.#dropped,
    };
  }

  /** 紧凑摘要：窗口/Agent 都只读这一份，不读适配器内部状态。 */
  summary() {
    const command = this.#current !== null
      ? {
        sequence: this.#current.sequence,
        operationId: this.#current.operationId,
        state: 'running',
        step: this.#current.step,
        steps: this.#current.steps,
        startedAt: this.#current.startedAt,
        endedAt: null,
        cancelReason: this.#current.cancelReason,
      }
      : this.#lastCommand;
    return Object.freeze({
      sessionId: this.#sessionId,
      state: this.#state,
      generation: this.#generation,
      projectKey: this.#projectKey,
      deviceId: this.#deviceId,
      endpointId: this.#endpointId,
      endpointGeneration: this.#endpointGeneration,
      runId: this.#runId,
      source: this.#source,
      simulated: this.#source === 'simulated',
      isolated: this.#state === 'isolated',
      // 隔离态不是"已关闭"：进程/在途可能仍未回收，唯一恢复路径是重启 Host。
      restartRequired: this.#state === 'isolated',
      recovery: this.#state === 'isolated' ? 'restart-host' : null,
      openedAt: this.#openedAt,
      closedAt: this.#closedAt,
      closeReason: this.#closeReason,
      command: command === null ? null : { ...command },
      progress: command === null
        ? null
        : { step: command.step, steps: command.steps, percent: command.steps === 0 ? 0 : Math.round((command.step / command.steps) * 100) },
      counters: { ...this.#counters },
      cursor: {
        next: this.#nextCursor,
        earliest: this.#entries.length > 0 ? this.#entries[0].cursor : this.#nextCursor,
        retained: this.#entries.length,
        dropped: this.#dropped,
      },
    });
  }

  /** 诊断计数：计时器/监听/进程都要在 close 后归零。 */
  stats() {
    const adapterStats = typeof this.#adapter.stats === 'function' ? this.#adapter.stats() : {};
    return {
      state: this.#state,
      sessions: 1,
      timers: this.#timers + (Number.isInteger(adapterStats?.timers) ? adapterStats.timers : 0),
      listeners: this.#listeners + (Number.isInteger(adapterStats?.listeners) ? adapterStats.listeners : 0),
      processes: Number.isInteger(adapterStats?.processes) ? adapterStats.processes : 0,
      pending: Number.isInteger(adapterStats?.pending) ? adapterStats.pending : 0,
      entries: this.#entries.length,
      dropped: this.#dropped,
    };
  }

  #record({ operationId = null, phase, step = 0, steps = 0, note = null } = {}) {
    const entry = Object.freeze({
      cursor: this.#nextCursor,
      at: this.#now(),
      operationId: typeof operationId === 'string' && operationId !== '' ? operationId : null,
      phase,
      step,
      steps,
      note: boundedNote(note),
    });
    this.#nextCursor += 1;
    this.#entries.push(entry);
    while (this.#entries.length > this.#maxEntries) {
      this.#entries.shift();
      this.#dropped += 1;
    }
    return entry;
  }
}

export function createDebugSession(options) {
  return new DebugSession(options);
}
