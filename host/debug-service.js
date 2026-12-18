/**
 * D1 模拟调试服务：默认关闭的隔离开发入口 + DebugSession 的宿主侧装配。
 *
 * 入口沿用 F7 能力声明（`host/drivers/debug-sim.js`，`action:null`、`entries:['shell']`、
 * `requires:{humanTerminalInput:true}`）：普通动作面、CLI 与 MCP 都到不了；只有 root
 * token + 已验证的壳身份能经 `/rpc` 的壳分派口调用。默认关闭由 `SKYLIGHT_DEBUG_SIM=1`
 * **且**显式设置 `SKYLIGHT_HOME`（隔离开发根）共同决定，避免误开在真实用户数据上。
 *
 * 关闭时（默认）本服务不构造会话、不建计时器、不开进程、不枚举 USB、不读日志、不碰
 * DOM；`command()` 直接回既有的 `device/unsupported`。模拟后端只产生 `simulated:true`
 * 的假证据：设备/端点的 source 是 `sim:debug`，六轴观察写进**既有**设备摘要，不新开
 * 第二套日志或流。
 *
 * 绑定复用 1A：`DeviceService.requireControl` 复核 confirmed 绑定、端点代次与 target
 * 可达；Run 由 `DeviceService.createRun` 建；关闭时只结束本服务拥有的会话与适配器。
 *
 * L3：只 import L0–L3。
 */

import { errorDetails, failure, operationErrorMessage, serviceErrorCode } from './operation-result.js';
import { resolveScope } from './project-scope.js';
import { createDebugSession } from './debug-session.js';
import { createSimDebugAdapter } from './debug-sim-adapter.js';
import { debugGateProblem } from './debug-gate.js';

/** 只在显式设置且隔离根存在时启用；两个条件缺一不可。 */
export const DEBUG_SIM_ENV = 'SKYLIGHT_DEBUG_SIM';

export function debugSimGateProblem(env = process.env) {
  return debugGateProblem({ env, flag: DEBUG_SIM_ENV });
}

export function debugSimEnabled(env = process.env) {
  return debugSimGateProblem(env) === null;
}

const SIM_LOCATOR_PREFIX = 'sim://';
const SIM_ENDPOINT_PREFIX = 'sim-probe:';
export const DEBUG_SIM_MAX_SESSIONS = 4;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function requiredText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} 必须是非空字符串`);
  }
  return value.trim();
}

function sessionKey(projectKey, deviceId) {
  return `${projectKey}\u0000${deviceId}`;
}

/**
 * @param {{
 *   enabled?: boolean,
 *   devices?: object | null,
 *   audit?: object | null,
 *   now?: () => number,
 *   maxSessions?: number,
 *   adapterFactory?: Function,
 * }} [options]
 */
export function createDebugService({
  enabled = false,
  devices = null,
  audit = null,
  now = Date.now,
  maxSessions = DEBUG_SIM_MAX_SESSIONS,
  adapterFactory = null,
  closeTimeoutMs = undefined,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('createDebugService now 必须是函数');
  if (enabled && (devices === null || typeof devices?.listDevices !== 'function')) {
    throw new TypeError('createDebugService 启用时需要 DeviceService');
  }
  const sessions = new Map();
  let sequence = 0;

  function disabled() {
    return failure('device/unsupported', '模拟调试默认关闭（未设置 SKYLIGHT_DEBUG_SIM + SKYLIGHT_HOME）', {
      details: { reason: 'debug-sim-disabled' },
    });
  }

  function scopeOf(ctx, params) {
    const requested = typeof params?.projectKey === 'string' && params.projectKey.trim() !== ''
      ? params.projectKey.trim()
      : null;
    const caller = isPlainObject(ctx?.scope) ? ctx.scope : null;
    if (caller !== null && caller.level === 'project') {
      if (requested !== null && requested !== caller.projectKey) {
        return { failure: failure('session/scope-required', 'projectKey 与令牌作用域不一致') };
      }
      return { scope: caller };
    }
    if (requested === null) {
      return { failure: failure('session/scope-required', '模拟调试需要显式 projectKey') };
    }
    try {
      return { scope: resolveScope({ level: 'project', projectKey: requested }) };
    } catch (error) {
      return { failure: failure('session/validation-failed', operationErrorMessage(error)) };
    }
  }

  function deviceOf(params) {
    const deviceId = typeof params?.deviceId === 'string' ? params.deviceId.trim() : '';
    return deviceId === '' ? null : deviceId;
  }

  function stateOf(scope, deviceId) {
    return devices.deviceState({ scope, deviceId, now: now() });
  }

  function projectionOf(scope, deviceId) {
    const view = stateOf(scope, deviceId);
    return {
      deviceId: view.deviceId,
      projectKey: view.projectKey,
      binding: view.binding,
      control: view.control,
      endpoints: view.endpoints.map((endpoint) => ({
        endpointId: endpoint.endpointId,
        kind: endpoint.kind,
        locator: endpoint.locator,
        generation: endpoint.generation,
        binding: endpoint.binding,
        present: endpoint.present,
      })),
      axes: view.axes,
      capturedAt: view.capturedAt,
    };
  }

  function observe(scope, deviceId, axis, value, extra = {}) {
    return devices.observeAxis({
      scope,
      deviceId,
      axis,
      value,
      source: 'sim:debug',
      ...extra,
    });
  }

  /**
   * 控制前的最小事实：只写 requireControl 需要的 interface/probe/target。
   * 设备/端点创建成功但 open 失败时，用 `clearAxes` 把这些轴写成 unknown，避免窗口
   * 看到一块没有会话却在 busy/running 的幽灵设备（N1）。
   */
  function prepareAxes(scope, deviceId) {
    observe(scope, deviceId, 'interface', 'online');
    observe(scope, deviceId, 'probe', 'available');
    observe(scope, deviceId, 'target', 'reachable');
  }

  /** 控制通过后的活动事实：全部标 `sim:debug`，写进既有六轴，不生成第二条状态源。 */
  function activeAxes(scope, deviceId) {
    observe(scope, deviceId, 'cpu', 'running');
    observe(scope, deviceId, 'firmware', 'unknown', { unavailableReason: 'simulated' });
    observe(scope, deviceId, 'occupancy', 'busy');
  }

  function idleAxes(scope, deviceId) {
    observe(scope, deviceId, 'cpu', 'unknown', { unavailableReason: 'debug-closed' });
    observe(scope, deviceId, 'occupancy', 'idle');
  }

  /** 失败/回滚：不留下 busy/running 假事实；设备记录保留，轴明确写 unknown。 */
  function clearAxes(scope, deviceId, reason = 'open-failed') {
    for (const axis of ['interface', 'probe', 'target', 'cpu', 'occupancy']) {
      observe(scope, deviceId, axis, 'unknown', { unavailableReason: reason });
    }
    observe(scope, deviceId, 'firmware', 'unknown', { unavailableReason: 'simulated' });
  }

  /** 关闭失败/超时：进入隔离态，occupancy 不能宣布 idle。 */
  function isolatedAxes(scope, deviceId, reason = 'close-failed') {
    observe(scope, deviceId, 'cpu', 'unknown', { unavailableReason: reason });
    observe(scope, deviceId, 'occupancy', 'unknown', { unavailableReason: reason });
  }

  /**
   * 只接受模拟端点：绝不把调试会话挂到真实探针/串口设备上。
   * 设备不存在时创建一个完全由本模块拥有的模拟设备（id 前缀仍是调用方给的 deviceId，
   * 身份证据与端点 locator 都在 `sim:` / `sim://` 命名空间，不会被当成真实设备）。
   */
  function ensureSimulatedDevice(scope, deviceId, endpointId = null) {
    let view = null;
    try {
      view = stateOf(scope, deviceId);
    } catch (error) {
      if (error?.code !== 'device/not-found') {
        return { failure: failure(serviceErrorCode(error, 'device/query-failed'), operationErrorMessage(error), { details: errorDetails(error) }) };
      }
    }
    if (view === null) {
      devices.addDevice({
        projectKey: scope.projectKey,
        deviceId,
        alias: `[sim] ${deviceId}`,
        identityEvidence: [{ kind: 'board-id', value: `sim:${deviceId}`, source: 'sim:debug', observedAt: now() }],
        createdAt: now(),
      });
      devices.addEndpoint({
        projectKey: scope.projectKey,
        endpointId: `${SIM_ENDPOINT_PREFIX}${deviceId}`,
        kind: 'probe',
        locator: `${SIM_LOCATOR_PREFIX}probe/${deviceId}`,
        generation: 1,
        binding: 'confirmed',
        deviceId,
        bindingEvidence: [{ kind: 'user-binding', value: deviceId, source: 'sim:debug', observedAt: now() }],
        present: true,
        observedAt: now(),
        source: 'sim:debug',
      });
      view = stateOf(scope, deviceId);
    }
    const simulated = view.endpoints.filter((endpoint) => endpoint.kind === 'probe'
      && typeof endpoint.locator === 'string' && endpoint.locator.startsWith(SIM_LOCATOR_PREFIX));
    if (simulated.length === 0) {
      return { failure: failure('device/unsupported', '设备没有模拟调试端点；模拟调试不接管真实设备', { details: { reason: 'not-simulated', deviceId } }) };
    }
    const endpoint = endpointId === null
      ? simulated[0]
      : simulated.find((candidate) => candidate.endpointId === endpointId) ?? null;
    if (endpoint === null) {
      return { failure: failure('device/not-found', `设备 ${deviceId} 没有模拟端点 ${String(endpointId)}`, { details: { reason: 'sim-endpoint-missing', endpointId } }) };
    }
    return { deviceId, endpoint };
  }

  function recordOpenAudit(ctx, run, deviceId, projectKey) {
    if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
    const display = isPlainObject(ctx?.client) ? ctx.client : {};
    const identity = isPlainObject(ctx?.identity) ? ctx.identity : {};
    const pending = audit.recordBestEffort({
      client: {
        kind: typeof identity.kind === 'string' ? identity.kind : 'shell',
        pid: Number.isInteger(display.pid) ? display.pid : process.pid,
        ...typeof display.name === 'string' && display.name.trim() !== '' ? { name: display.name.trim() } : {},
      },
      sessionId: run.runId,
      sessionType: 'device',
      project: projectKey,
      action: 'runs.create',
      outcome: 'succeeded',
      code: null,
      details: { runId: run.runId, deviceId },
    });
    if (pending !== null && typeof pending?.catch === 'function') pending.catch(() => {});
  }

  function sessionOf(scope, deviceId) {
    return sessions.get(sessionKey(scope.projectKey, deviceId)) ?? null;
  }

  function openSession(ctx, scope, params, deviceId) {
    const key = sessionKey(scope.projectKey, deviceId);
    const existing = sessions.get(key) ?? null;
    if (existing !== null && existing.state !== 'closed') {
      return failure('device/busy', '该设备已有活跃调试会话', { details: { reason: 'debug-session-open', deviceId } });
    }
    const active = [...sessions.values()].filter((session) => session.state !== 'closed').length;
    if (active >= maxSessions) {
      return failure('device/busy', '模拟调试会话数已达上限', { details: { reason: 'session-limit', maxSessions } });
    }
    const ensured = ensureSimulatedDevice(scope, deviceId, typeof params.endpointId === 'string' ? params.endpointId : null);
    if (ensured.failure !== undefined) return ensured.failure;
    prepareAxes(scope, deviceId);
    let view;
    try {
      view = devices.requireControl({
        scope,
        deviceId,
        endpointId: ensured.endpoint.endpointId,
        expectedGeneration: Number.isInteger(params.generation) ? params.generation : ensured.endpoint.generation,
        now: now(),
      });
    } catch (error) {
      clearAxes(scope, deviceId, 'open-failed');
      return failure(serviceErrorCode(error, 'device/unsupported'), operationErrorMessage(error), { details: errorDetails(error) });
    }
    let run;
    try {
      run = devices.createRun({
        scope,
        deviceId,
        bootEpoch: Number.isInteger(params.bootEpoch) ? params.bootEpoch : 0,
        startedAt: now(),
        now: now(),
      });
    } catch (error) {
      clearAxes(scope, deviceId, 'run-create-failed');
      return failure(serviceErrorCode(error, 'device/run-create-failed'), operationErrorMessage(error), { details: errorDetails(error) });
    }
    activeAxes(scope, deviceId);
    const generation = existing === null ? 1 : existing.generation + 1;
    // 复评残余 1：适配器工厂可能在 activeAxes/createRun 之后才抛错。这里必须回滚
    // 六轴与 Run，否则会留下一块没有会话却在 busy/running 的幽灵设备。
    let adapter;
    try {
      adapter = typeof adapterFactory === 'function'
        ? adapterFactory({ scope, deviceId, endpoint: ensured.endpoint })
        : createSimDebugAdapter({ now });
    } catch (error) {
      clearAxes(scope, deviceId, 'adapter-create-failed');
      try {
        devices.completeRun({ scope, runId: run.runId, outcome: 'unknown', endedAt: now() });
      } catch {
        // 运行记录收尾失败不改变"会话没有建立"的结论。
      }
      return failure('device/unsupported', `调试适配器创建失败：${operationErrorMessage(error)}`, {
        details: { reason: 'adapter-create-failed', cause: error instanceof Error ? error.name : 'unknown' },
      });
    }
    let session;
    try {
      session = createDebugSession({
        sessionId: `sim-debug-${++sequence}`,
        projectKey: scope.projectKey,
        deviceId,
        endpointId: ensured.endpoint.endpointId,
        endpointGeneration: ensured.endpoint.generation,
        runId: run.runId,
        generation,
        source: 'simulated',
        adapter,
        now,
        ...closeTimeoutMs === undefined ? {} : { closeTimeoutMs },
      });
    } catch (error) {
      clearAxes(scope, deviceId, 'adapter-invalid');
      try {
        devices.completeRun({ scope, runId: run.runId, outcome: 'unknown', endedAt: now() });
      } catch {
        // 同上。
      }
      if (adapter !== null && typeof adapter?.close === 'function') {
        Promise.resolve().then(() => adapter.close()).catch(() => {});
      }
      return failure('device/unsupported', `调试适配器接口不完整：${operationErrorMessage(error)}`, {
        details: { reason: 'adapter-invalid' },
      });
    }
    sessions.set(key, session);
    recordOpenAudit(ctx, run, deviceId, scope.projectKey);
    return {
      ok: true,
      value: {
        simulated: true,
        summary: session.summary(),
        run,
        endpoint: { endpointId: ensured.endpoint.endpointId, generation: ensured.endpoint.generation },
        device: projectionOf(scope, deviceId),
        binding: view.binding,
      },
    };
  }

  /**
   * 能力处理器入口：`ctx` 来自分派器（已验证身份/作用域），`params` 由 F7 参数表校验。
   * 所有失败都回既有错误码；不在这里写第二套错误词汇。
   */
  async function command({ ctx, params } = {}) {
    const source = isPlainObject(params) ? params : {};
    const name = typeof source.command === 'string' ? source.command : '';
    // stats 永远可读：用于证明默认关闭时没有会话/计时器/进程，不创建任何东西。
    if (name === 'stats') return { ok: true, value: { simulated: true, ...stats() } };
    if (enabled !== true) return disabled();
    if (name === 'probe') {
      const scoped = scopeOf(ctx, source);
      if (scoped.failure !== undefined) return scoped.failure;
      return {
        ok: true,
        value: {
          simulated: true,
          probes: [{
            probeId: 'sim-probe-1',
            kind: 'probe',
            locator: `${SIM_LOCATOR_PREFIX}probe/sim-probe-1`,
            simulated: true,
            source: 'sim:debug',
          }],
          capturedAt: now(),
        },
      };
    }
    const scoped = scopeOf(ctx, source);
    if (scoped.failure !== undefined) return scoped.failure;
    const scope = scoped.scope;
    const deviceId = deviceOf(source);
    if (deviceId === null) {
      return failure('session/validation-failed', 'deviceId 必须是非空字符串');
    }
    if (name === 'open') return openSession(ctx, scope, source, deviceId);

    const session = sessionOf(scope, deviceId);
    if (name === 'state' || name === 'read') {
      if (session === null) {
        return failure('device/not-found', `没有设备 ${deviceId} 的调试会话`, { details: { reason: 'debug-session-not-found', deviceId } });
      }
      if (name === 'read') {
        return { ok: true, value: { simulated: true, ...session.read({ cursor: source.cursor, maxEntries: source.maxEntries }) } };
      }
      // N2：state 只读已有快照（含 TTL/stale），不在这里重新观测；刷新发生在
      // open/run 的迁移点与 run 的进度回调上。
      return {
        ok: true,
        value: {
          simulated: true,
          summary: session.summary(),
          device: projectionOf(scope, deviceId),
        },
      };
    }
    if (name === 'run') {
      if (session === null) {
        return failure('device/not-found', `没有设备 ${deviceId} 的调试会话`, { details: { reason: 'debug-session-not-found', deviceId } });
      }
      const snapshot = session.summary();
      if (session.state !== 'open') {
        return failure('session/closed', '调试会话已关闭，不能再发起命令', { details: { sessionId: session.sessionId } });
      }
      prepareAxes(scope, deviceId);
      try {
        devices.requireControl({
          scope,
          deviceId,
          endpointId: snapshot.endpointId,
          expectedGeneration: snapshot.endpointGeneration,
          now: now(),
        });
      } catch (error) {
        clearAxes(scope, deviceId, 'control-failed');
        return failure(serviceErrorCode(error, 'device/stale'), operationErrorMessage(error), { details: errorDetails(error) });
      }
      activeAxes(scope, deviceId);
      return session.run({
        operationId: ctx?.operationId ?? null,
        steps: source.steps,
        intervalMs: source.intervalMs,
        signal: ctx?.signal ?? null,
        deadlineAt: ctx?.deadlineAt ?? null,
        onProgress: () => activeAxes(scope, deviceId),
      });
    }
    if (name === 'cancel') {
      if (session === null) {
        return failure('device/not-found', `没有设备 ${deviceId} 的调试会话`, { details: { reason: 'debug-session-not-found', deviceId } });
      }
      const cancelled = session.cancel({
        reason: typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'caller',
        operationId: typeof source.operationId === 'string' ? source.operationId : null,
      });
      return { ok: true, value: { simulated: true, cancel: cancelled, summary: session.summary() } };
    }
    if (name === 'close') {
      if (session === null) {
        return failure('device/not-found', `没有设备 ${deviceId} 的调试会话`, { details: { reason: 'debug-session-not-found', deviceId } });
      }
      const closed = await session.close({
        reason: typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'caller',
      });
      if (closed.ok !== true) {
        // N3：关闭超时/适配器失败进入隔离态；occupancy 不能写 idle，错误如实透出。
        isolatedAxes(scope, deviceId, closed.reason ?? 'close-failed');
        try {
          devices.completeRun({
            scope,
            runId: closed.summary.runId,
            outcome: 'unknown',
            endedAt: now(),
          });
        } catch {
          // 运行记录收尾失败不改变隔离态结论。
        }
        return failure('device/outcome-unknown', `调试会话关闭失败：${closed.reason ?? 'close-failed'}`, {
          details: { reason: closed.reason ?? 'close-failed', sessionId: session.sessionId },
        });
      }
      idleAxes(scope, deviceId);
      try {
        // 运行记录随调试会话收尾（stopped），不留下永远 running 的 Run。
        devices.completeRun({
          scope,
          runId: closed.summary.runId,
          outcome: 'stopped',
          endedAt: now(),
        });
      } catch {
        // Run 收尾失败不改变会话已关闭的事实；设备模型会保留最后状态。
      }
      return {
        ok: true,
        value: {
          simulated: true,
          closed: closed.closed === true,
          alreadyClosed: closed.alreadyClosed === true,
          summary: closed.summary,
          device: projectionOf(scope, deviceId),
        },
      };
    }
    return failure('session/validation-failed', `未知模拟调试命令 ${name}`);
  }

  /**
   * 隔离开发入口的窗口证据：把最近会话的 operation id / 动作 / 阶段 / 进度压成一条
   * bounded feedback，交给既有 `devices.state.recent.feedback` 显示。不是第二套日志：
   * 只有一行内存字符串，不落盘、不开流、不新增 DOM。
   */
  function feedbackFor({ projectKey, deviceId, now: at } = {}) {
    if (typeof projectKey !== 'string' || projectKey.trim() === ''
      || typeof deviceId !== 'string' || deviceId.trim() === '') return null;
    const session = sessions.get(sessionKey(projectKey, deviceId));
    if (session === undefined) return null;
    const summary = session.summary();
    const command = summary.command;
    const operationId = typeof command?.operationId === 'string' && command.operationId !== ''
      ? command.operationId
      : null;
    const step = Number.isInteger(command?.step) ? command.step : 0;
    const steps = Number.isInteger(command?.steps) ? command.steps : 0;
    const phase = typeof command?.state === 'string' ? command.state : summary.state;
    return {
      text: `[sim] debug op=${operationId ?? '-'} · action=debug.run · phase=${phase} · progress=${step}/${steps} · session=${summary.sessionId} · source=simulated`,
      hostTime: Number.isInteger(at) ? at : now(),
      source: 'debug',
      sessionId: summary.sessionId,
      operationId,
      phase,
      step,
      steps,
      simulated: true,
    };
  }

  function stats() {
    const all = [...sessions.values()];
    const each = all.map((session) => session.stats());
    return {
      enabled: enabled === true,
      sessions: all.filter((session) => session.state !== 'closed').length,
      totalSessions: all.length,
      timers: each.reduce((total, item) => total + item.timers, 0),
      listeners: each.reduce((total, item) => total + item.listeners, 0),
      processes: each.reduce((total, item) => total + item.processes, 0),
      pending: each.reduce((total, item) => total + item.pending, 0),
    };
  }

  async function dispose() {
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.all(all.map(async (session) => {
      const closed = session.state !== 'closed'
        ? await session.close({ reason: 'host-shutdown' })
        : { ok: true, alreadyClosed: true };
      const summary = session.summary();
      try {
        devices.completeRun({
          scope: resolveScope({ level: 'project', projectKey: summary.projectKey }),
          runId: summary.runId,
          outcome: closed.ok === true ? 'stopped' : 'unknown',
          endedAt: now(),
        });
      } catch {
        // 运行记录收尾失败不阻断主机收尾。
      }
    }));
  }

  return Object.freeze({ command, feedbackFor, stats, dispose });
}
