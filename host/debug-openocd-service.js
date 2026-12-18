/**
 * D4 真实 OpenOCD 调试服务（Phase A：假工具验证；默认关闭）。
 *
 * 入口是 F7 壳能力 `debug.openocd`（`action:null`、`entries:['shell']`、
 * `requires:{humanTerminalInput:true}`、`mcp:null`）：普通动作面、CLI 与产品 MCP 都到不了。
 * 默认关闭由三条同时满足才放行：`SKYLIGHT_DEBUG_OPENOCD=1`、显式隔离的
 * `SKYLIGHT_HOME`、显式 `SKYLIGHT_OPENOCD_PATH`；缺一即 `device/unsupported`。
 *
 * 与 `sim.debug` 并列但互斥：两者同时开启时本服务拒绝启用，避免同一个 Host 里出现
 * 两个调试后端争同一块板。一个 Host 同时只允许一个活跃 OpenOCD 会话/进程。
 *
 * 复用 D1 的 `DebugSession`（状态机/generation/单在途/取消/期限/closeOnce/进度游标/
 * 摘要）与 1A 的 Device/Endpoint/Run；不新增会话种类、日志 source、审计词汇、错误族、
 * 公开动作或 MCP 工具。真实身份只用 OpenOCD 输出的 MAC 与 USB locator（
 * `usb-jtag://303A:1001/<mac>`），不写任何 `sim:` 证据。
 *
 * L3：import L0–L3 与 L1 适配器。
 */

import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { errorDetails, failure, operationErrorMessage, serviceErrorCode } from './operation-result.js';
import { resolveScope } from './project-scope.js';
import { createDebugSession } from './debug-session.js';
import { debugGateProblem, textOf } from './debug-gate.js';
import {
  DEBUG_OPENOCD_BOARD_CONFIG,
  DEBUG_OPENOCD_SOURCE,
  createOpenOcdAdapter,
  openOcdScriptsDirFor,
} from './debug-openocd-adapter.js';

export const DEBUG_OPENOCD_FLAG = 'SKYLIGHT_DEBUG_OPENOCD';
export const DEBUG_OPENOCD_PATH_ENV = 'SKYLIGHT_OPENOCD_PATH';
export const DEBUG_OPENOCD_SCRIPTS_ENV = 'SKYLIGHT_OPENOCD_SCRIPTS';
/** 测试专用：数组形式的命令前缀（只在显式调试门内读取；生产不设）。 */
export const DEBUG_OPENOCD_PREFIX_ENV = 'SKYLIGHT_OPENOCD_PREFIX_ARGS';
export const DEBUG_OPENOCD_MAX_SESSIONS = 1;
export const DEBUG_OPENOCD_OPEN_TIMEOUT_MS = 20_000;
export const DEBUG_OPENOCD_PROBE_TIMEOUT_MS = 3_000;

const MAC_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;
const ENDPOINT_LOCATOR_PREFIX = 'usb-jtag://303A:1001/';

/** 门禁原因：`null` 才是启用。UI/证据可以把它原样写出来，不靠猜。 */
export function debugOpenOcdGateProblem(env = process.env) {
  const base = debugGateProblem({
    env,
    flag: DEBUG_OPENOCD_FLAG,
    extra: [[DEBUG_OPENOCD_PATH_ENV, env?.[DEBUG_OPENOCD_PATH_ENV]]],
  });
  if (base !== null) return base;
  if (!isAbsolute(env[DEBUG_OPENOCD_PATH_ENV].trim())) {
    return `${DEBUG_OPENOCD_PATH_ENV} 必须是绝对路径`;
  }
  if (env.SKYLIGHT_DEBUG_SIM === '1') {
    return 'SKYLIGHT_DEBUG_SIM 与 SKYLIGHT_DEBUG_OPENOCD 不能同时启用';
  }
  return null;
}

export function debugOpenOcdEnabled(env = process.env) {
  return debugOpenOcdGateProblem(env) === null;
}

function prefixArgsOf(env) {
  const raw = textOf(env?.[DEBUG_OPENOCD_PREFIX_ENV]);
  if (raw === null) return { args: [] };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { problem: `${DEBUG_OPENOCD_PREFIX_ENV} 必须是 JSON 字符串数组` };
  }
  if (!Array.isArray(parsed) || parsed.length > 16
    || parsed.some((item) => typeof item !== 'string' || item.length > 4_096)) {
    return { problem: `${DEBUG_OPENOCD_PREFIX_ENV} 必须是至多 16 个、每个至多 4096 字符的字符串数组` };
  }
  return { args: parsed };
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function sessionKey(projectKey, deviceId) {
  return `${projectKey}\u0000${deviceId}`;
}

function normalizeMac(value) {
  const mac = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return MAC_PATTERN.test(mac) ? mac : null;
}

function withOperationId(result, operationId) {
  if (typeof operationId !== 'string' || operationId === '') return result;
  if (result === null || typeof result !== 'object' || result.ok !== false) return result;
  if (result.error?.details?.operationId === operationId) return result;
  return {
    ...result,
    error: {
      ...result.error,
      details: { ...(result.error?.details ?? {}), operationId },
    },
  };
}

/**
 * @param {{
 *   enabled?: boolean,
 *   devices?: object | null,
 *   audit?: object | null,
 *   now?: () => number,
 *   env?: object,
 *   maxSessions?: number,
 *   adapterFactory?: Function | null,
 *   closeTimeoutMs?: number,
 *   openTimeoutMs?: number,
 *   probeTimeoutMs?: number,
 * }} [options]
 */
export function createOpenOcdDebugService({
  enabled = false,
  devices = null,
  audit = null,
  now = Date.now,
  env = process.env,
  maxSessions = DEBUG_OPENOCD_MAX_SESSIONS,
  adapterFactory = null,
  closeTimeoutMs = undefined,
  openTimeoutMs = DEBUG_OPENOCD_OPEN_TIMEOUT_MS,
  probeTimeoutMs = DEBUG_OPENOCD_PROBE_TIMEOUT_MS,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('createOpenOcdDebugService now 必须是函数');
  if (enabled && (devices === null || typeof devices?.listDevices !== 'function')) {
    throw new TypeError('createOpenOcdDebugService 启用时需要 DeviceService');
  }
  const gateProblem = debugOpenOcdGateProblem(env);
  const active = enabled === true && gateProblem === null;
  const toolPath = textOf(env?.[DEBUG_OPENOCD_PATH_ENV]);
  const scriptsDir = textOf(env?.[DEBUG_OPENOCD_SCRIPTS_ENV])
    ?? (toolPath === null ? null : openOcdScriptsDirFor(toolPath));
  const prefix = prefixArgsOf(env);
  const sessions = new Map();
  const stranded = [];
  let opening = null;
  let sessionSequence = 0;
  let openSequence = 0;

  function disabled() {
    return failure('device/unsupported', '真实 OpenOCD 调试默认关闭（需要 SKYLIGHT_DEBUG_OPENOCD=1、隔离 SKYLIGHT_HOME 与 SKYLIGHT_OPENOCD_PATH）', {
      details: { reason: 'debug-openocd-disabled', gate: gateProblem ?? 'enabled=false' },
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
      return { failure: failure('session/scope-required', '真实调试需要显式 projectKey') };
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

  function observe(scope, deviceId, axis, value, extra = {}) {
    return devices.observeAxis({
      scope,
      deviceId,
      axis,
      value,
      source: DEBUG_OPENOCD_SOURCE,
      ...extra,
    });
  }

  /** 打开成功后：接口/探针/目标都来自本次 OpenOCD 的实际输出。 */
  function linkAxes(scope, deviceId) {
    observe(scope, deviceId, 'interface', 'online');
    observe(scope, deviceId, 'probe', 'available');
    observe(scope, deviceId, 'target', 'reachable');
  }

  function activeAxes(scope, deviceId, haltedDuringConnect) {
    observe(scope, deviceId, 'cpu', haltedDuringConnect === true ? 'halted' : 'unknown', {
      unavailableReason: haltedDuringConnect === true ? undefined : 'cpu-state-not-observed',
    });
    observe(scope, deviceId, 'firmware', 'unknown', { unavailableReason: 'image-unverified' });
    observe(scope, deviceId, 'occupancy', 'busy');
  }

  function idleAxes(scope, deviceId) {
    observe(scope, deviceId, 'cpu', 'unknown', { unavailableReason: 'debug-closed' });
    observe(scope, deviceId, 'occupancy', 'idle');
  }

  function unknownAxes(scope, deviceId, reason) {
    observe(scope, deviceId, 'cpu', 'unknown', { unavailableReason: reason });
    observe(scope, deviceId, 'occupancy', 'unknown', { unavailableReason: reason });
  }

  function clearAxes(scope, deviceId, reason) {
    for (const axis of ['interface', 'probe', 'target', 'cpu', 'occupancy']) {
      observe(scope, deviceId, axis, 'unknown', { unavailableReason: reason });
    }
    observe(scope, deviceId, 'firmware', 'unknown', { unavailableReason: 'image-unverified' });
  }

  function projectionOf(scope, deviceId) {
    const view = devices.deviceState({ scope, deviceId, now: now() });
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

  function evidenceOf(openValue) {
    return Object.freeze({
      source: DEBUG_OPENOCD_SOURCE,
      toolKind: 'openocd',
      toolVersion: openValue.toolVersion,
      mac: openValue.mac,
      deviceId: openValue.deviceId,
      endpointId: `usb-jtag:${openValue.mac}`,
      endpointLocator: `${ENDPOINT_LOCATOR_PREFIX}${openValue.mac}`,
      target: openValue.target,
      targets: [...openValue.targets],
      cpu0Reachable: openValue.cpu0Reachable === true,
      cpu0Examined: openValue.cpu0Examined === true,
      cpu1Examination: openValue.cpu1Examination,
      dualCoreClaim: false,
      resetCause: openValue.resetCause === null ? null : { ...openValue.resetCause },
      haltedDuringConnect: openValue.haltedDuringConnect === true,
      haltedPc: openValue.haltedPc ?? null,
      tclPort: openValue.tclPort,
      pid: openValue.pid,
      startup: openValue.startup === undefined || openValue.startup === null ? null : { ...openValue.startup },
      // 调试端点与串口端点分开登记；不把 COM19 或 PnP 线索并进来，也不声称统一。
      serialRelation: Object.freeze({
        unified: false,
        note: 'debug endpoint is registered separately from any serial endpoint (e.g. COM19); no automatic unification is claimed',
      }),
    });
  }

  /** 校验适配器给的打开证据；任何一项缺失都按"结果未知"处理，不猜。 */
  function validateOpenValue(value) {
    if (!isPlainObject(value)) return 'open-evidence-invalid';
    const mac = normalizeMac(value.mac);
    if (mac === null) return 'identity-invalid';
    if (value.deviceId !== `esp32s3:${mac}`) return 'identity-invalid';
    if (value.source !== DEBUG_OPENOCD_SOURCE) return 'source-invalid';
    if (value.cpu0Reachable !== true || value.cpu0Examined !== true) return 'cpu0-not-examined';
    if (!Array.isArray(value.targets) || !value.targets.includes('esp32s3.cpu0')) return 'cpu0-target-missing';
    if (!Number.isInteger(value.tclPort) || value.tclPort <= 0 || value.tclPort > 65_535) return 'tcl-port-invalid';
    if (!Number.isInteger(value.pid) || value.pid <= 0) return 'tool-pid-invalid';
    return null;
  }

  /**
   * 按 OpenOCD 证据登记设备：MAC 是设备身份，USB locator 是端点位置。串口端点不合并。
   * 设备记录可能已存在（同一 Host 内重开），此时只刷新端点观测。
   */
  function registerDevice(scope, openValue) {
    const mac = normalizeMac(openValue.mac);
    if (mac === null) return { failure: failure('device/outcome-unknown', 'OpenOCD 的 MAC 不可用', { details: { reason: 'identity-invalid' } }) };
    const deviceId = `esp32s3:${mac}`;
    let existing = null;
    try {
      existing = devices.deviceState({ scope, deviceId, now: now() });
    } catch (error) {
      if (error?.code !== 'device/not-found') throw error;
    }
    if (existing === null) {
      devices.addDevice({
        projectKey: scope.projectKey,
        deviceId,
        alias: `ESP32-S3 ${mac}`,
        identityEvidence: [{ kind: 'device-identity', value: mac, source: DEBUG_OPENOCD_SOURCE, observedAt: now() }],
        createdAt: now(),
      });
    }
    const endpoint = devices.observeEndpoint({
      projectKey: scope.projectKey,
      endpointId: `usb-jtag:${mac}`,
      kind: 'probe',
      locator: `${ENDPOINT_LOCATOR_PREFIX}${mac}`,
      generation: 1,
      deviceId,
      bindingEvidence: [{ kind: 'device-identity', value: mac, source: DEBUG_OPENOCD_SOURCE, observedAt: now() }],
      present: true,
      observedAt: now(),
      source: DEBUG_OPENOCD_SOURCE,
    });
    if (endpoint.binding !== 'confirmed') {
      return {
        failure: failure('device/ambiguous', 'USB-JTAG 端点没有与 MAC 形成确定绑定', {
          details: { reason: 'binding-not-confirmed', deviceId, endpointId: endpoint.endpointId, binding: endpoint.binding },
        }),
      };
    }
    return { deviceId, mac, endpoint, device: existing };
  }

  /** 适配器清理也要有界：open 失败的清理不能把整个命令挂死。 */
  function closeAdapter(adapter) {
    if (adapter === null || adapter === undefined || typeof adapter.close !== 'function') return Promise.resolve({ ok: true });
    const limit = closeTimeoutMs ?? 3_000;
    return new Promise((done) => {
      let settled = false;
      const timer = setTimeout(() => finish({ ok: false, reason: 'close-timeout' }), limit);
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done(result);
      }
      Promise.resolve()
        .then(() => adapter.close())
        .then((value) => finish(value ?? { ok: true }), (error) => finish({ ok: false, reason: error instanceof Error ? error.message : String(error) }));
    });
  }

  /**
   * N3：open 失败时的清理结果必须检查。close 失败就把适配器留在 stranded 里，
   * stats 仍能看见它的进程/监听/在途；后续 open 拒绝再起第二个，直到重启 Host。
   */
  async function cleanupOrStrand(adapter, reason, details = {}) {
    const closed = await closeAdapter(adapter);
    if (closed?.ok === false) {
      stranded.push({
        adapter,
        reason: closed.reason ?? reason ?? 'close-failed',
        at: now(),
        ...details,
      });
      return { ok: false, reason: closed.reason ?? 'close-failed' };
    }
    return { ok: true };
  }

  function openFailure(result, operationId, cleanup, details = {}) {
    if (cleanup?.ok !== false) return result;
    return failure('device/outcome-unknown', 'OpenOCD 打开失败且清理未完成，需要重启 Host', {
      details: {
        ...details,
        reason: 'open-failed-cleanup-failed',
        cleanup: cleanup.reason ?? null,
        restartRequired: true,
        recovery: 'restart-host',
        ...typeof operationId === 'string' && operationId !== '' ? { operationId } : {},
      },
    });
  }

  async function openSession(ctx, scope, params) {
    const operationId = typeof ctx?.operationId === 'string' && ctx.operationId !== '' ? ctx.operationId : null;
    const running = [...sessions.values()].filter((record) => record.session.state !== 'closed');
    if (opening !== null || running.length >= maxSessions) {
      return failure('device/busy', '已有活跃的真实调试会话', {
        details: { reason: opening !== null ? 'open-in-flight' : 'session-limit', maxSessions },
      });
    }
    if (stranded.length > 0) {
      return failure('device/busy', '上一次调试工具清理未完成，需要重启 Host 后再打开', {
        details: {
          reason: 'stranded-adapter',
          count: stranded.length,
          restartRequired: true,
          recovery: 'restart-host',
          ...operationId === null ? {} : { operationId },
        },
      });
    }
    if (prefix.problem !== undefined) {
      return failure('device/unsupported', prefix.problem, { details: { reason: 'prefix-args-invalid' } });
    }
    if (adapterFactory === null) {
      if (toolPath === null || scriptsDir === null) {
        return failure('device/unsupported', 'OpenOCD 路径未配置', { details: { reason: 'debug-openocd-disabled' } });
      }
      if (!existsSync(toolPath)) {
        return failure('device/unsupported', `OpenOCD 不存在：${toolPath}`, { details: { reason: 'tool-missing', path: toolPath } });
      }
      if (!existsSync(resolve(scriptsDir, DEBUG_OPENOCD_BOARD_CONFIG))) {
        return failure('device/unsupported', `OpenOCD 缺少板级脚本：${resolve(scriptsDir, DEBUG_OPENOCD_BOARD_CONFIG)}`, {
          details: { reason: 'scripts-missing', scriptsDir },
        });
      }
    }
    let adapter;
    try {
      adapter = typeof adapterFactory === 'function'
        ? adapterFactory({ env, toolPath, scriptsDir, boardConfig: DEBUG_OPENOCD_BOARD_CONFIG })
        : createOpenOcdAdapter({
          command: toolPath,
          prefixArgs: prefix.args,
          scriptsDir,
          boardConfig: DEBUG_OPENOCD_BOARD_CONFIG,
          env,
          now,
        });
    } catch (error) {
      return failure('device/unsupported', `调试适配器创建失败：${operationErrorMessage(error)}`, {
        details: { reason: 'adapter-create-failed', cause: error instanceof Error ? error.name : 'unknown' },
      });
    }
    if (adapter === null || typeof adapter.request !== 'function' || typeof adapter.close !== 'function') {
      const cleanup = await cleanupOrStrand(adapter, 'adapter-invalid');
      return openFailure(failure('device/unsupported', '调试适配器接口不完整', { details: { reason: 'adapter-invalid' } }), operationId, cleanup);
    }
    opening = adapter;
    let opened;
    try {
      opened = await adapter.request({
        id: `open-${++openSequence}`,
        operationId,
        method: 'open',
        params: {},
        signal: ctx?.signal ?? null,
        timeoutMs: openTimeoutMs,
      });
    } catch (error) {
      const cleanup = await cleanupOrStrand(adapter, 'adapter-threw');
      opening = null;
      return openFailure(failure('device/outcome-unknown', `OpenOCD 打开异常：${operationErrorMessage(error)}`, {
        details: { reason: 'adapter-threw', cause: error instanceof Error ? error.name : 'unknown' },
      }), operationId, cleanup);
    }
    if (opened === null || typeof opened !== 'object' || opened.ok !== true) {
      const result = opened !== null && typeof opened === 'object' && opened.ok === false
        ? withOperationId(opened, operationId)
        : failure('device/outcome-unknown', 'OpenOCD 打开没有返回结果信封', { details: { reason: 'adapter-shape' } });
      const cleanup = await cleanupOrStrand(adapter, 'open-failed');
      opening = null;
      return openFailure(result, operationId, cleanup);
    }
    const invalid = validateOpenValue(opened.value);
    if (invalid !== null) {
      const cleanup = await cleanupOrStrand(adapter, 'open-evidence-invalid');
      opening = null;
      return openFailure(failure('device/outcome-unknown', `OpenOCD 打开证据不完整（${invalid}）`, {
        details: { reason: invalid },
      }), operationId, cleanup, { invalid });
    }
    const openValue = opened.value;
    const mac = normalizeMac(openValue.mac);
    let registered;
    try {
      registered = registerDevice(scope, openValue);
    } catch (error) {
      const cleanup = await cleanupOrStrand(adapter, 'device-register-failed');
      opening = null;
      return openFailure(failure(serviceErrorCode(error, 'device/outcome-unknown'), operationErrorMessage(error), {
        details: { ...errorDetails(error), reason: 'device-register-failed' },
      }), operationId, cleanup);
    }
    if (registered.failure !== undefined) {
      clearAxes(scope, registered.failure.error?.details?.deviceId ?? `esp32s3:${mac}`, 'registration-failed');
      const cleanup = await cleanupOrStrand(adapter, 'registration-failed');
      opening = null;
      return openFailure(withOperationId(registered.failure, operationId), operationId, cleanup);
    }
    const { deviceId, endpoint } = registered;
    try {
      linkAxes(scope, deviceId);
      activeAxes(scope, deviceId, openValue.haltedDuringConnect);
      devices.requireControl({
        scope,
        deviceId,
        endpointId: endpoint.endpointId,
        expectedGeneration: endpoint.generation,
        now: now(),
      });
    } catch (error) {
      clearAxes(scope, deviceId, 'control-failed');
      const cleanup = await cleanupOrStrand(adapter, 'open-control-failed');
      opening = null;
      return openFailure(failure(serviceErrorCode(error, 'device/stale'), operationErrorMessage(error), {
        details: { ...errorDetails(error), reason: 'open-control-failed' },
      }), operationId, cleanup);
    }
    let run;
    try {
      run = devices.createRun({ scope, deviceId, bootEpoch: 0, startedAt: now(), now: now() });
    } catch (error) {
      clearAxes(scope, deviceId, 'run-create-failed');
      const cleanup = await cleanupOrStrand(adapter, 'run-create-failed');
      opening = null;
      return openFailure(failure(serviceErrorCode(error, 'device/run-create-failed'), operationErrorMessage(error), {
        details: errorDetails(error),
      }), operationId, cleanup);
    }
    const key = sessionKey(scope.projectKey, deviceId);
    const previous = sessions.get(key) ?? null;
    const generation = previous === null ? 1 : previous.session.generation + 1;
    let session;
    try {
      session = createDebugSession({
        sessionId: `openocd-debug-${++sessionSequence}`,
        projectKey: scope.projectKey,
        deviceId,
        endpointId: endpoint.endpointId,
        endpointGeneration: endpoint.generation,
        runId: run.runId,
        generation,
        source: DEBUG_OPENOCD_SOURCE,
        adapter,
        now,
        ...closeTimeoutMs === undefined ? {} : { closeTimeoutMs },
      });
    } catch (error) {
      clearAxes(scope, deviceId, 'session-create-failed');
      try {
        devices.completeRun({ scope, runId: run.runId, outcome: 'unknown', endedAt: now() });
      } catch {
        // 收尾失败不改变"会话没有建立"的事实。
      }
      const cleanup = await cleanupOrStrand(adapter, 'session-create-failed');
      opening = null;
      return openFailure(failure('device/unsupported', `调试会话创建失败：${operationErrorMessage(error)}`, {
        details: { reason: 'session-create-failed' },
      }), operationId, cleanup);
    }
    const evidence = evidenceOf({ ...openValue, mac, deviceId });
    const diagnostics = typeof adapter.diagnostics === 'function' ? adapter.diagnostics() : null;
    const runtime = diagnostics === null ? null : {
      pid: diagnostics.pid,
      tclPort: diagnostics.tclPort,
      toolVersion: diagnostics.evidence?.toolVersion ?? null,
      args: Array.isArray(diagnostics.args) ? [...diagnostics.args] : [],
      source: DEBUG_OPENOCD_SOURCE,
      startup: openValue.startup === undefined || openValue.startup === null ? null : { ...openValue.startup },
      connectionEvidence: diagnostics.evidence === null || diagnostics.evidence === undefined ? null : {
        cpu0Examined: diagnostics.evidence.cpu0Examined,
        cpu1Examination: diagnostics.evidence.cpu1Examination,
        haltedDuringConnect: diagnostics.evidence.haltedDuringConnect,
        haltedPc: diagnostics.evidence.haltedPc,
        resetCause: diagnostics.evidence.resetCause === null ? null : { ...diagnostics.evidence.resetCause },
      },
      logTail: typeof diagnostics.output?.stderr === 'string' ? diagnostics.output.stderr.slice(-4096) : '',
    };
    sessions.set(key, {
      session,
      adapter,
      evidence,
      lastAction: 'debug.open',
      openOperationId: operationId,
      openPhase: 'succeeded',
      openedAt: now(),
    });
    opening = null;
    recordOpenAudit(ctx, run, deviceId, scope.projectKey);
    return {
      ok: true,
      value: {
        source: DEBUG_OPENOCD_SOURCE,
        simulated: false,
        operationId,
        summary: session.summary(),
        run,
        endpoint: { endpointId: endpoint.endpointId, generation: endpoint.generation, locator: endpoint.locator },
        device: projectionOf(scope, deviceId),
        target: evidence,
        runtime,
      },
    };
  }

  async function runProbe(ctx, scope, deviceId, params, record) {
    const summary = record.session.summary();
    if (record.session.state === 'isolated') {
      return failure('device/outcome-unknown', '调试会话处于隔离态，需要重启 Host 后再试', {
        details: { reason: summary.closeReason ?? 'isolated', sessionId: summary.sessionId, restartRequired: true, recovery: 'restart-host' },
      });
    }
    if (record.session.state !== 'open') {
      return failure('session/closed', '调试会话已关闭，不能再发起命令', { details: { sessionId: summary.sessionId } });
    }
    if (summary.command !== null && summary.command.state === 'running') {
      return failure('device/busy', '调试会话已有在途命令', { details: { reason: 'command-in-flight', operationId: summary.command.operationId } });
    }
    const operationId = typeof ctx?.operationId === 'string' && ctx.operationId !== '' ? ctx.operationId : null;
    const status = await record.adapter.request({
      id: `status-${++openSequence}`,
      operationId,
      method: 'status',
      params: {},
      signal: ctx?.signal ?? null,
      timeoutMs: probeTimeoutMs,
    });
    if (status === null || typeof status !== 'object' || status.ok !== true) {
      const result = status !== null && typeof status === 'object' && status.ok === false
        ? withOperationId(status, operationId)
        : failure('device/outcome-unknown', 'OpenOCD 链路复核没有返回结果', { details: { reason: 'adapter-shape' } });
      clearAxes(scope, deviceId, 'link-check-failed');
      return result;
    }
    try {
      linkAxes(scope, deviceId);
      devices.requireControl({
        scope,
        deviceId,
        endpointId: summary.endpointId,
        expectedGeneration: Number.isInteger(params?.generation) ? params.generation : summary.endpointGeneration,
        now: now(),
      });
    } catch (error) {
      return withOperationId(failure(serviceErrorCode(error, 'device/stale'), operationErrorMessage(error), {
        details: errorDetails(error),
      }), operationId);
    }
    record.lastAction = 'debug.run';
    const result = await record.session.execute({
      method: 'probe',
      params: {},
      operationId,
      signal: ctx?.signal ?? null,
      deadlineAt: ctx?.deadlineAt ?? null,
      timeoutMs: probeTimeoutMs,
    });
    if (result !== null && typeof result === 'object' && result.ok === true) {
      const resumed = result.value?.resumed === true;
      observe(scope, deviceId, 'cpu', resumed ? 'running' : 'unknown', {
        unavailableReason: resumed ? undefined : 'resume-unconfirmed',
      });
      observe(scope, deviceId, 'target', 'reachable');
      observe(scope, deviceId, 'occupancy', 'busy');
      return {
        ...result,
        value: {
          ...result.value,
          deviceId,
          sessionId: summary.sessionId,
          operationId,
          device: projectionOf(scope, deviceId),
          target: record.evidence,
        },
      };
    }
    const adapterStats = typeof record.adapter.stats === 'function' ? record.adapter.stats() : {};
    const outcomeUnknown = result?.cancelled === true || result?.timeout === true
      || result?.error?.code === 'device/outcome-unknown' || adapterStats.targetStateUnknown === true;
    if (outcomeUnknown) {
      unknownAxes(scope, deviceId, 'outcome-unknown');
    } else if (result?.error?.code === 'device/target-absent') {
      observe(scope, deviceId, 'target', 'absent');
      observe(scope, deviceId, 'cpu', 'unknown', { unavailableReason: 'target-absent' });
      observe(scope, deviceId, 'occupancy', 'unknown', { unavailableReason: 'target-absent' });
    }
    return result;
  }

  async function closeSession(scope, deviceId, params, record, ctx) {
    const reason = typeof params?.reason === 'string' && params.reason !== '' ? params.reason : 'caller';
    const closed = await record.session.close({ reason });
    const adapterStats = typeof record.adapter.stats === 'function' ? record.adapter.stats() : {};
    if (closed.ok !== true) {
      unknownAxes(scope, deviceId, closed.reason ?? 'close-failed');
      try {
        devices.completeRun({ scope, runId: closed.summary.runId, outcome: 'unknown', endedAt: now() });
      } catch {
        // 运行记录收尾失败不改变隔离态结论。
      }
      return failure('device/outcome-unknown', `调试会话关闭失败：${closed.reason ?? 'close-failed'}，需要重启 Host`, {
        details: {
          reason: closed.reason ?? 'close-failed',
          sessionId: record.session.sessionId,
          restartRequired: true,
          recovery: 'restart-host',
          operationId: ctx?.operationId ?? null,
        },
      });
    }
    if (adapterStats.targetStateUnknown === true) {
      // 进程已回收，但最后一次 halt/resume 没有确认：不能写 idle 假装目标一定在跑。
      unknownAxes(scope, deviceId, 'outcome-unknown');
      try {
        devices.completeRun({ scope, runId: closed.summary.runId, outcome: 'unknown', endedAt: now() });
      } catch {
        // 同上。
      }
    } else {
      idleAxes(scope, deviceId);
      try {
        devices.completeRun({ scope, runId: closed.summary.runId, outcome: 'stopped', endedAt: now() });
      } catch {
        // 同上。
      }
    }
    return {
      ok: true,
      value: {
        source: DEBUG_OPENOCD_SOURCE,
        simulated: false,
        closed: closed.closed === true,
        alreadyClosed: closed.alreadyClosed === true,
        targetState: adapterStats.targetStateUnknown === true ? 'unknown' : 'unverified',
        occupancy: adapterStats.targetStateUnknown === true ? 'unknown' : 'idle',
        restartRequired: closed.summary.restartRequired === true,
        recovery: closed.summary.recovery ?? null,
        summary: closed.summary,
        device: projectionOf(scope, deviceId),
      },
    };
  }

  async function command({ ctx, params } = {}) {
    const source = isPlainObject(params) ? params : {};
    const name = typeof source.command === 'string' ? source.command : '';
    if (name === 'stats') {
      return {
        ok: true,
        value: {
          source: DEBUG_OPENOCD_SOURCE,
          simulated: false,
          ...stats(),
        },
      };
    }
    if (active !== true) return disabled();
    const scoped = scopeOf(ctx, source);
    if (scoped.failure !== undefined) return scoped.failure;
    const scope = scoped.scope;
    if (name === 'open') return openSession(ctx, scope, source);
    const deviceId = deviceOf(source);
    if (deviceId === null) {
      return failure('session/validation-failed', 'deviceId 必须是非空字符串');
    }
    const record = sessionOf(scope, deviceId);
    if (record === null) {
      return failure('device/not-found', `没有设备 ${deviceId} 的真实调试会话`, {
        details: { reason: 'debug-session-not-found', deviceId },
      });
    }
    if (name === 'state' || name === 'read') {
      if (name === 'read') {
        return {
          ok: true,
          value: { source: DEBUG_OPENOCD_SOURCE, simulated: false, ...record.session.read({ cursor: source.cursor, maxEntries: source.maxEntries }) },
        };
      }
      const summary = record.session.summary();
      return {
        ok: true,
        value: {
          source: DEBUG_OPENOCD_SOURCE,
          simulated: false,
          summary,
          device: projectionOf(scope, deviceId),
          target: record.evidence,
          restartRequired: summary.restartRequired === true,
          recovery: summary.recovery ?? null,
        },
      };
    }
    if (name === 'run') return runProbe(ctx, scope, deviceId, source, record);
    if (name === 'cancel') {
      const cancelled = record.session.cancel({
        reason: typeof source.reason === 'string' && source.reason !== '' ? source.reason : 'caller',
        operationId: typeof source.operationId === 'string' ? source.operationId : null,
      });
      return {
        ok: true,
        value: { source: DEBUG_OPENOCD_SOURCE, simulated: false, cancel: cancelled, summary: record.session.summary() },
      };
    }
    if (name === 'close') return closeSession(scope, deviceId, source, record, ctx);
    return failure('session/validation-failed', `未知真实调试命令 ${name}`);
  }

  function feedbackFor({ projectKey, deviceId, now: at } = {}) {
    if (typeof projectKey !== 'string' || projectKey.trim() === ''
      || typeof deviceId !== 'string' || deviceId.trim() === '') return null;
    const record = sessions.get(sessionKey(projectKey, deviceId));
    if (record === undefined) return null;
    const summary = record.session.summary();
    const command = summary.command;
    const operationId = typeof command?.operationId === 'string' && command.operationId !== ''
      ? command.operationId
      : record.openOperationId;
    const action = command === null ? 'debug.open' : (record.lastAction ?? 'debug.run');
    const phase = typeof command?.state === 'string' ? command.state : record.openPhase ?? summary.state;
    const step = Number.isInteger(command?.step) ? command.step : (command === null ? 1 : 0);
    const steps = Number.isInteger(command?.steps) ? command.steps : 1;
    return {
      text: `[ocd] debug op=${operationId ?? '-'} · action=${action} · phase=${phase} · progress=${step}/${steps} · session=${summary.sessionId} · source=openocd`,
      hostTime: Number.isInteger(at) ? at : now(),
      source: 'debug',
      sessionId: summary.sessionId,
      operationId: operationId ?? null,
      phase,
      step,
      steps,
      simulated: false,
      openocd: true,
    };
  }

  function stats() {
    const all = [...sessions.values()];
    const each = all.map((record) => record.session.stats());
    const openingStats = opening !== null && typeof opening.stats === 'function' ? opening.stats() : null;
    const strandedStats = stranded
      .map((entry) => (typeof entry.adapter?.stats === 'function' ? entry.adapter.stats() : null))
      .filter((item) => item !== null && typeof item === 'object');
    const sum = (key) => each.reduce((total, item) => total + (Number.isInteger(item[key]) ? item[key] : 0), 0)
      + (openingStats !== null && Number.isInteger(openingStats[key]) ? openingStats[key] : 0)
      + strandedStats.reduce((total, item) => total + (Number.isInteger(item[key]) ? item[key] : 0), 0);
    return {
      enabled: active,
      gate: active ? 'enabled' : (gateProblem ?? 'disabled'),
      sessions: all.filter((record) => record.session.state !== 'closed').length,
      totalSessions: all.length,
      timers: sum('timers'),
      listeners: sum('listeners'),
      processes: sum('processes'),
      pending: sum('pending'),
      opening: opening !== null,
      isolated: all.filter((record) => record.session.state === 'isolated').length,
      stranded: stranded.length,
    };
  }

  async function dispose() {
    const all = [...sessions.values()];
    sessions.clear();
    const adapters = new Set(all.map((record) => record.adapter));
    if (opening !== null) adapters.add(opening);
    opening = null;
    for (const entry of stranded) adapters.add(entry.adapter);
    stranded.length = 0;
    await Promise.all(all.map(async (record) => {
      const summary = record.session.summary();
      const closed = record.session.state !== 'closed'
        ? await record.session.close({ reason: 'host-shutdown' })
        : { ok: true, alreadyClosed: true };
      try {
        devices.completeRun({
          scope: resolveScope({ level: 'project', projectKey: summary.projectKey }),
          runId: summary.runId,
          outcome: closed.ok === true && record.adapter?.stats?.().targetStateUnknown !== true ? 'stopped' : 'unknown',
          endedAt: now(),
        });
      } catch {
        // 运行记录收尾失败不阻断主机收尾。
      }
    }));
    for (const adapter of adapters) {
      await closeAdapter(adapter);
    }
  }

  return Object.freeze({ command, feedbackFor, stats, dispose });
}
