/**
 * 批次 1A：设备目录 + 绑定 + 运行/证据的最小子集（Host 内部）。
 *
 * 这个模块把 `device-model.js` 的形状和 `device-observation.js` 的状态轴接起来，
 * 但只实现批 1 需要的语义：
 *
 * - 设备与端点可以离线存在，查询按 `{scope}` 过滤（`entryVisible`，与其它 Host
 *   记录同一条作用域漏斗）；
 * - 端点重新枚举时 `generation` 递增，旧的用户绑定随 generation 失效，绑定降级为
 *   `candidate`；控制必须重新确认（`requireControl` 只在 `confirmed` 上放行）；
 * - 串口会话只能作为**会话端口线索**接入端点，COM 号不会成为设备身份；没有用户
 *   确认或设备身份证据时最多是 `candidate`；
 * - Run 创建时把 `deviceRefs`/`evidenceRefs` 冻结下来，证据引用只保存既有日志/raw
 *   游标，绝不保存宿主路径。
 *
 * 这里没有资源锁、探针占用、计划/令牌和真实 OpenOCD 访问——那些属于批次 2。
 *
 * L3：只 import L0–L3（`log-archive.js` 的 `isSafeLogSegment` 是 sessionId 的唯一
 * 安全字符集来源）。
 */

import { entryVisible, requireScope, resolveProjectKey } from './project-scope.js';
import { isSafeLogSegment } from './log-archive.js';
import { StateProjection } from './device-observation.js';
import {
  DeviceModelError,
  aggregateBinding,
  controlVerdict,
  createBindingClue,
  createDevice,
  createEndpoint,
  createEvidenceRef,
  createRun,
  durableIdentityValueOf,
  isComLocator,
  RUN_OUTCOMES,
} from './device-model.js';

const USER_BINDING_CLUE = 'user-binding';

const keyOf = (projectKey, id) => `${projectKey}\u0000${id}`;

function freezeList(list) {
  return Object.freeze(list.slice());
}

/** 端点视图（不带任何内部 Map 引用）。 */
function endpointView(endpoint) {
  return Object.freeze({
    endpointId: endpoint.endpointId,
    projectKey: endpoint.projectKey,
    kind: endpoint.kind,
    locator: endpoint.locator,
    generation: endpoint.generation,
    binding: endpoint.binding,
    deviceId: endpoint.deviceId,
    present: endpoint.present,
    bindingEvidence: freezeList(endpoint.bindingEvidence.map((clue) => ({ ...clue }))),
    observedAt: endpoint.observedAt,
    source: endpoint.source,
  });
}

function runView(run) {
  return Object.freeze({
    runId: run.runId,
    projectKey: run.projectKey,
    deviceRefs: freezeList(run.deviceRefs),
    startedAt: run.startedAt,
    bootEpoch: run.bootEpoch,
    outcome: run.outcome,
    evidenceRefs: freezeList(run.evidenceRefs.map((ref) => ({ ...ref }))),
    sessionId: run.sessionId,
    endedAt: run.endedAt,
  });
}

function mergeClues(existing, incoming) {
  const seen = new Set();
  const merged = [];
  for (const clue of [...existing, ...incoming]) {
    const identity = `${clue.kind}\u0000${clue.value}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    merged.push(clue);
  }
  return merged;
}

/** Host 内部设备/端点/运行目录。 */
export class DeviceService {
  #devices = new Map();
  #endpoints = new Map();
  #userBindings = new Map();
  #projections = new Map();
  #runs = new Map();
  #runSeq = 0;
  #now;

  constructor({ now = Date.now } = {}) {
    if (typeof now !== 'function') throw new TypeError('DeviceService now 必须是函数');
    this.#now = now;
  }

  /* ─────────────────────────── 设备与端点 ─────────────────────────── */

  /** 登记一个逻辑设备（项目内稳定）。 */
  addDevice(input) {
    const device = createDevice(input);
    const key = keyOf(device.projectKey, device.deviceId);
    if (this.#devices.has(key)) {
      throw new DeviceModelError('device/invalid', `设备 ${device.deviceId} 已存在`);
    }
    this.#devices.set(key, device);
    return { ...device, identityEvidence: device.identityEvidence.map((item) => ({ ...item })) };
  }

  /** 直接登记一个端点（夹具/未来的被动枚举器用）。 */
  addEndpoint(input) {
    const endpoint = createEndpoint(input);
    this.#assertDeviceExists(endpoint.projectKey, endpoint.deviceId);
    const key = keyOf(endpoint.projectKey, endpoint.endpointId);
    if (this.#endpoints.has(key)) {
      throw new DeviceModelError('device/invalid', `端点 ${endpoint.endpointId} 已存在`);
    }
    this.#endpoints.set(key, endpoint);
    return endpointView(endpoint);
  }

  #assertDeviceExists(projectKey, deviceId) {
    if (deviceId === null || deviceId === undefined) return;
    if (!this.#devices.has(keyOf(projectKey, deviceId))) {
      throw new DeviceModelError('device/not-found', `设备 ${deviceId} 不存在`);
    }
  }

  /**
   * 观测/刷新一个端点。同一 endpointId 的 locator 变了表示重新枚举：
   * `generation` 递增，旧绑定降级为 `candidate`，必须重新确认。
   */
  observeEndpoint({
    projectKey,
    endpointId,
    kind,
    locator,
    deviceId = null,
    bindingEvidence = [],
    present = true,
    observedAt,
    source = 'host:observe',
  } = {}) {
    const at = observedAt === undefined ? this.#now() : observedAt;
    const project = resolveProjectKey(projectKey);
    const key = keyOf(project, endpointId);
    this.#assertDeviceExists(project, deviceId);
    const existing = this.#endpoints.get(key);
    const clues = bindingEvidence.map((clue) => createBindingClue({ ...clue, observedAt: clue.observedAt ?? at }));
    // 重新枚举（locator 变了）或断线后重新出现，都要求复核旧绑定：generation 递增。
    const recheckRequired = existing !== undefined
      && (existing.locator !== locator || (existing.present === false && present === true));
    const generation = existing === undefined
      ? 1
      : recheckRequired ? existing.generation + 1 : existing.generation;
    const effectiveDeviceId = deviceId ?? existing?.deviceId ?? null;
    const mergedClues = mergeClues(existing?.bindingEvidence ?? [], clues);
    const resolved = this.#resolveEndpointBinding({
      projectKey: project,
      endpointId,
      generation,
      present,
      deviceId: effectiveDeviceId,
      clues: mergedClues,
      reenumerated: recheckRequired,
    });
    const endpoint = createEndpoint({
      projectKey: project,
      endpointId,
      kind,
      locator,
      generation,
      binding: resolved.binding,
      deviceId: resolved.deviceId,
      bindingEvidence: resolved.evidence,
      present,
      observedAt: at,
      source,
    });
    this.#endpoints.set(key, endpoint);
    return endpointView(endpoint);
  }

  /**
   * 端点绑定判定。只有两种情况给 confirmed：
   * 1. 用户明确绑定，且绑定记录的 generation 与端点当前 generation 一致；
   * 2. 线索里有可匹配的设备身份证据（`device-identity`，且设备身份证据同值）。
   *
   * 其余（USB 复合设备、PnP、会话端口）最多 candidate；重新枚举后即使还有旧
   * deviceId 也只算 candidate。
   */
  #resolveEndpointBinding({ projectKey, endpointId, generation, present, deviceId, clues, reenumerated }) {
    if (present !== true) {
      return { binding: 'offline', deviceId, evidence: clues };
    }
    const user = this.#userBindings.get(keyOf(projectKey, endpointId));
    if (user !== undefined && user.generation === generation && user.deviceId === deviceId) {
      return {
        binding: 'confirmed',
        deviceId,
        evidence: mergeClues(clues, [createBindingClue({ kind: USER_BINDING_CLUE, value: deviceId, source: 'user' })]),
      };
    }
    const identity = durableIdentityValueOf(clues);
    if (identity !== null) {
      const match = [...this.#devices.values()].find((device) => device.projectKey === projectKey
        && device.identityEvidence.some((item) => (item.kind === 'device-identity' || item.kind === 'board-id') && item.value === identity));
      if (match !== undefined) {
        return { binding: 'confirmed', deviceId: match.deviceId, evidence: clues };
      }
    }
    if (reenumerated === true && deviceId !== null) {
      // 旧绑定需要复核：保留关联用于历史/候选浏览，但不再是确定身份。
      return { binding: 'candidate', deviceId, evidence: clues };
    }
    if (deviceId !== null) return { binding: 'candidate', deviceId, evidence: clues };
    return { binding: 'ambiguous', deviceId: null, evidence: clues };
  }

  /**
   * 用户/夹具明确绑定一组端点到设备。
   *
   * @param {{
   *   scope: object, deviceId: string, endpointIds: string[],
   *   userConfirmed?: boolean, evidence?: object[], at?: number,
   * }} input
   */
  bindDevice({ scope, deviceId, endpointIds, userConfirmed = false, evidence = [], at } = {}) {
    const resolvedScope = requireScope(scope);
    const device = this.#resolveDevice(deviceId, resolvedScope);
    if (!Array.isArray(endpointIds) || endpointIds.length === 0) {
      throw new DeviceModelError('device/invalid', 'bindDevice 至少需要一个 endpointId');
    }
    const moment = at === undefined ? this.#now() : at;
    const clues = evidence.map((clue) => createBindingClue({ ...clue, observedAt: clue.observedAt ?? moment }));
    const durable = durableIdentityValueOf(clues);
    const durableMatch = durable !== null && device.identityEvidence.some(
      (item) => (item.kind === 'device-identity' || item.kind === 'board-id') && item.value === durable,
    );
    const updated = [];
    for (const endpointId of endpointIds) {
      const endpoint = this.#endpoints.get(keyOf(device.projectKey, endpointId));
      if (endpoint === undefined) {
        throw new DeviceModelError('device/not-found', `端点 ${endpointId} 不存在`);
      }
      if (!entryVisible(endpoint, resolvedScope)) {
        throw new DeviceModelError('device/not-found', `端点 ${endpointId} 不在当前作用域`);
      }
      if (userConfirmed === true) {
        if (endpoint.present !== true) {
          throw new DeviceModelError('device/offline', `端点 ${endpointId} 当前不可达，不能确认绑定`);
        }
        this.#userBindings.set(keyOf(device.projectKey, endpointId), {
          deviceId: device.deviceId,
          generation: endpoint.generation,
          boundAt: moment,
        });
      }
      const binding = endpoint.present !== true
        ? 'offline'
        : userConfirmed === true || durableMatch ? 'confirmed' : 'candidate';
      const nextEvidence = userConfirmed === true
        ? mergeClues(endpoint.bindingEvidence, [createBindingClue({ kind: USER_BINDING_CLUE, value: device.deviceId, source: 'user' })])
        : mergeClues(endpoint.bindingEvidence, clues);
      const next = createEndpoint({
        ...endpoint,
        binding,
        deviceId: device.deviceId,
        bindingEvidence: nextEvidence,
        observedAt: moment,
        source: userConfirmed === true ? 'host:user-binding' : 'host:binding',
      });
      this.#endpoints.set(keyOf(device.projectKey, endpointId), next);
      updated.push(endpointView(next));
    }
    return { device: { ...device, identityEvidence: device.identityEvidence.map((item) => ({ ...item })) }, endpoints: updated };
  }

  /**
   * 把一条会话投影接入成 serial 端点。
   *
   * COM 号只进 `session-port` 线索；`stableId`（PnP/序列号）进 `pnp` 线索，两者都
   * 只能支撑 candidate。端点 id 优先用 stableId，这样换 COM 号仍能看出是同一个
   * 接口（generation 递增），而不会把 COM 号当板卡身份。
   */
  observeSession({ projectKey, session, at } = {}) {
    if (session === null || typeof session !== 'object') {
      throw new DeviceModelError('device/invalid', 'observeSession 需要会话投影');
    }
    const project = resolveProjectKey(projectKey);
    const moment = at === undefined ? this.#now() : at;
    const sessionId = typeof session.id === 'string' && session.id !== '' ? session.id : null;
    if (sessionId === null) throw new DeviceModelError('device/invalid', '会话投影缺少 id');
    const stableId = typeof session.stableId === 'string' && session.stableId.trim() !== '' ? session.stableId.trim() : null;
    const locator = typeof session.path === 'string' && session.path.trim() !== '' ? session.path.trim() : sessionId;
    const endpointId = stableId === null ? `serial:${sessionId}` : `serial:${stableId}`;
    const evidence = [{ kind: 'session-port', value: locator, source: 'session' }];
    if (stableId !== null) evidence.push({ kind: 'pnp', value: stableId, source: 'session' });
    const present = session.presence !== 'offline' && session.state !== 'closed' && session.state !== 'error';
    return this.observeEndpoint({
      projectKey: project,
      endpointId,
      kind: 'serial',
      locator,
      bindingEvidence: evidence,
      present,
      observedAt: moment,
      source: `session:${sessionId}`,
    });
  }

  /** 把一条探针枚举记录接入成 probe 端点（被动的观察结果，不打开探针）。 */
  observeProbe({
    projectKey,
    probeId,
    locator,
    deviceId = null,
    present = true,
    serialNumber = null,
    pnpId = null,
    usbCompositeId = null,
    at,
  } = {}) {
    const project = resolveProjectKey(projectKey);
    if (typeof probeId !== 'string' || probeId.trim() === '') {
      throw new DeviceModelError('device/invalid', 'observeProbe 需要非空 probeId');
    }
    const moment = at === undefined ? this.#now() : at;
    const evidence = [];
    const pnp = typeof pnpId === 'string' && pnpId.trim() !== '' ? pnpId.trim()
      : typeof serialNumber === 'string' && serialNumber.trim() !== '' ? serialNumber.trim() : null;
    if (pnp !== null) evidence.push({ kind: 'pnp', value: pnp, source: 'probe' });
    if (typeof usbCompositeId === 'string' && usbCompositeId.trim() !== '') {
      evidence.push({ kind: 'usb-composite', value: usbCompositeId.trim(), source: 'probe' });
    }
    return this.observeEndpoint({
      projectKey: project,
      endpointId: `probe:${probeId}`,
      kind: 'probe',
      locator,
      deviceId,
      bindingEvidence: evidence,
      present,
      observedAt: moment,
      source: 'probe:pnp',
    });
  }

  /** 断连：端点全部离线、绑定降级 offline、六条状态轴立即失效并保留最后观测。 */
  disconnectDevice({ scope, deviceId, at, reason = 'disconnected' } = {}) {
    const resolvedScope = requireScope(scope);
    const device = this.#resolveDevice(deviceId, resolvedScope);
    const moment = at === undefined ? this.#now() : at;
    for (const endpoint of this.#endpointsFor(device.projectKey, device.deviceId)) {
      const next = createEndpoint({
        ...endpoint,
        binding: 'offline',
        present: false,
        observedAt: moment,
        source: 'host:disconnect',
      });
      this.#endpoints.set(keyOf(endpoint.projectKey, endpoint.endpointId), next);
    }
    this.#projectionFor(device).disconnect({ at: moment, reason });
    return this.deviceState({ scope: resolvedScope, deviceId, now: moment });
  }

  /* ─────────────────────────── 状态轴 ─────────────────────────── */

  #projectionFor(device) {
    const key = keyOf(device.projectKey, device.deviceId);
    let projection = this.#projections.get(key);
    if (projection === undefined) {
      projection = new StateProjection({ now: this.#now });
      this.#projections.set(key, projection);
    }
    return projection;
  }

  /** 记一条状态轴观测（夹具/未来的被动观察器用）。 */
  observeAxis({ scope, deviceId, axis, value, source, observedAt, ttlMs, unavailableReason } = {}) {
    const resolvedScope = requireScope(scope);
    const device = this.#resolveDevice(deviceId, resolvedScope);
    return this.#projectionFor(device).observe(axis, {
      value,
      source,
      ...observedAt === undefined ? {} : { observedAt },
      ...ttlMs === undefined ? {} : { ttlMs },
      ...unavailableReason === undefined ? {} : { unavailableReason },
    });
  }

  /* ─────────────────────────── 查询 ─────────────────────────── */

  #visibleDevices(scope) {
    return [...this.#devices.values()].filter((device) => entryVisible(device, scope));
  }

  #resolveDevice(deviceId, scope) {
    if (typeof deviceId !== 'string' || deviceId.trim() === '') {
      throw new DeviceModelError('device/invalid', 'deviceId 必须是非空字符串');
    }
    const matches = this.#visibleDevices(scope).filter((device) => device.deviceId === deviceId.trim());
    if (matches.length === 0) {
      throw new DeviceModelError('device/not-found', `没有设备 ${deviceId}`);
    }
    if (matches.length > 1) {
      throw new DeviceModelError('device/ambiguous', `设备 ${deviceId} 在多个项目里存在，需要项目级作用域`);
    }
    return matches[0];
  }

  #endpointsFor(projectKey, deviceId) {
    return [...this.#endpoints.values()].filter(
      (endpoint) => endpoint.projectKey === projectKey && endpoint.deviceId === deviceId,
    );
  }

  #sessionsOf(sessions) {
    return Array.isArray(sessions) ? sessions : [];
  }

  #syncSessions({ scope, sessions, at }) {
    for (const session of this.#sessionsOf(sessions)) {
      const projectKey = typeof session.project === 'string' && session.project !== '' ? session.project : scope.projectKey;
      // 只有串口会话能变成 serial 端点；SSH 不是设备接口。
      if (session.sessionType !== undefined && session.sessionType !== 'serial') continue;
      this.observeSession({ projectKey, session, at });
    }
  }

  /** 设备级视图：字段 + 端点 + 聚合绑定 + 控制判据 + 六轴快照。 */
  deviceView(device, scope, { now } = {}) {
    const at = now === undefined ? this.#now() : now;
    const endpoints = this.#endpointsFor(device.projectKey, device.deviceId)
      .filter((endpoint) => entryVisible(endpoint, scope))
      .map(endpointView);
    const binding = aggregateBinding(endpoints);
    const projection = this.#projectionFor(device);
    const axes = projection.snapshot({ now: at }).axes;
    return Object.freeze({
      deviceId: device.deviceId,
      projectKey: device.projectKey,
      alias: device.alias,
      identityEvidence: freezeList(device.identityEvidence.map((item) => ({ ...item }))),
      binding,
      control: controlVerdict(binding),
      endpoints,
      candidates: freezeList(endpoints.filter((endpoint) => endpoint.binding === 'candidate' || endpoint.binding === 'ambiguous')),
      history: freezeList(endpoints.filter((endpoint) => endpoint.binding === 'offline')),
      axes,
      capturedAt: at,
    });
  }

  /**
   * 列出调用方作用域内的设备。候选与历史（offline）都返回——它们只用于浏览，
   * `control.allowed` 会明确说不能控制。
   */
  listDevices({ scope, sessions = [], now } = {}) {
    const resolvedScope = requireScope(scope);
    const at = now === undefined ? this.#now() : now;
    this.#syncSessions({ scope: resolvedScope, sessions, at });
    const devices = this.#visibleDevices(resolvedScope)
      .map((device) => this.deviceView(device, resolvedScope, { now: at }));
    const unboundEndpoints = [...this.#endpoints.values()]
      .filter((endpoint) => entryVisible(endpoint, resolvedScope) && endpoint.deviceId === null)
      .map(endpointView);
    return Object.freeze({
      projectKey: resolvedScope.level === 'project' ? resolvedScope.projectKey : null,
      devices: freezeList(devices),
      unboundEndpoints: freezeList(unboundEndpoints),
      capturedAt: at,
    });
  }

  /** 单设备状态（设备页的 Host 侧真相）。 */
  deviceState({ scope, deviceId, sessions = [], now } = {}) {
    const resolvedScope = requireScope(scope);
    const at = now === undefined ? this.#now() : now;
    this.#syncSessions({ scope: resolvedScope, sessions, at });
    const device = this.#resolveDevice(deviceId, resolvedScope);
    return this.deviceView(device, resolvedScope, { now: at });
  }

  /**
   * 控制前的身份复核：只有 confirmed 绑定放行。
   * @throws {DeviceModelError} 码在既有 `device/` 族（`device/ambiguous` / `device/target-absent`）
   */
  requireControl({ scope, deviceId, now } = {}) {
    const view = this.deviceState({ scope, deviceId, now });
    if (view.control.allowed !== true) {
      throw new DeviceModelError(
        view.control.code,
        `设备 ${deviceId} 的绑定是 ${view.binding}，不能执行依赖确定身份的控制`,
        { deviceId, binding: view.binding, reason: view.control.reason },
      );
    }
    return view;
  }

  /* ─────────────────────────── 运行与证据 ─────────────────────────── */

  #evidenceRefsOf(evidenceRefs) {
    if (!Array.isArray(evidenceRefs)) {
      throw new DeviceModelError('device/evidence-invalid', 'evidenceRefs 必须是数组');
    }
    return evidenceRefs.map((ref) => {
      const normalized = createEvidenceRef(ref);
      if (!isSafeLogSegment(normalized.sessionId)) {
        throw new DeviceModelError('device/evidence-invalid', 'evidence.sessionId 不是合法的日志会话 id');
      }
      if (isComLocator(normalized.sessionId)) {
        throw new DeviceModelError('device/evidence-invalid', 'COM 号不能作为证据会话 id');
      }
      return normalized;
    });
  }

  /**
   * 创建一次运行记录。候选绑定也能建 Run（浏览/历史），控制是否允许由调用方另行
   * `requireControl` 判定。
   */
  createRun({ scope, deviceRefs, deviceId = null, sessionId = null, bootEpoch = 0, evidenceRefs = [], startedAt, now } = {}) {
    const resolvedScope = requireScope(scope);
    const at = now === undefined ? this.#now() : now;
    const refs = Array.isArray(deviceRefs) && deviceRefs.length > 0
      ? deviceRefs
      : deviceId === null || deviceId === undefined ? [] : [deviceId];
    if (refs.length === 0) {
      throw new DeviceModelError('device/invalid', 'runs.create 至少需要一个 deviceRef/deviceId');
    }
    const resolved = refs.map((ref) => this.#resolveDevice(ref, resolvedScope));
    const projectKeys = new Set(resolved.map((device) => device.projectKey));
    if (projectKeys.size !== 1) {
      throw new DeviceModelError('device/ambiguous', '一次运行不能跨项目引用设备');
    }
    const run = createRun({
      runId: `run-${++this.#runSeq}`,
      projectKey: resolved[0].projectKey,
      deviceRefs: refs,
      startedAt: startedAt === undefined ? at : startedAt,
      bootEpoch,
      outcome: 'running',
      evidenceRefs: this.#evidenceRefsOf(evidenceRefs),
      sessionId,
    });
    if (this.#runs.has(run.runId)) throw new DeviceModelError('device/invalid', `运行 ${run.runId} 已存在`);
    this.#runs.set(run.runId, run);
    return runView(run);
  }

  #resolveRun(runId, scope) {
    if (typeof runId !== 'string' || runId.trim() === '') {
      throw new DeviceModelError('device/invalid', 'runId 必须是非空字符串');
    }
    const run = this.#runs.get(runId);
    if (run === undefined || !entryVisible(run, scope)) {
      throw new DeviceModelError('device/run-not-found', `没有运行 ${runId}`);
    }
    return run;
  }

  /** 收尾一次运行。不允许把 running 当成终态写回。 */
  completeRun({ scope, runId, outcome, endedAt, now } = {}) {
    const resolvedScope = requireScope(scope);
    if (!RUN_OUTCOMES.includes(outcome) || outcome === 'running') {
      throw new DeviceModelError('device/invalid', `终结 outcome 必须是 ${RUN_OUTCOMES.filter((item) => item !== 'running').join(' / ')} 之一`);
    }
    const run = this.#resolveRun(runId, resolvedScope);
    const at = endedAt === undefined ? (now === undefined ? this.#now() : now) : endedAt;
    const next = createRun({ ...run, outcome, endedAt: at });
    this.#runs.set(next.runId, next);
    return runView(next);
  }

  /** 运行 + 证据引用；证据不足时仍可浏览已记录的部分（不伪造补全）。 */
  runsEvidence({ scope, runId } = {}) {
    const resolvedScope = requireScope(scope);
    const run = this.#resolveRun(runId, resolvedScope);
    return Object.freeze({
      run: runView(run),
      evidenceRefs: freezeList(run.evidenceRefs.map((ref) => ({ ...ref }))),
    });
  }

  /** 追加证据引用（例如串口采集过程中拿到的 logs.read/raw.read 游标）。 */
  attachEvidence({ scope, runId, evidenceRefs } = {}) {
    const resolvedScope = requireScope(scope);
    const run = this.#resolveRun(runId, resolvedScope);
    const merged = [...run.evidenceRefs, ...this.#evidenceRefsOf(evidenceRefs)];
    const next = createRun({ ...run, evidenceRefs: merged });
    this.#runs.set(next.runId, next);
    return runView(next);
  }

  /** 运行历史（按开始时间倒序），供设备页/复盘浏览。 */
  listRuns({ scope } = {}) {
    const resolvedScope = requireScope(scope);
    return freezeList([...this.#runs.values()]
      .filter((run) => entryVisible(run, resolvedScope))
      .sort((left, right) => right.startedAt - left.startedAt)
      .map(runView));
  }
}

/** 组合根入口。 */
export function createDeviceService(options = {}) {
  return new DeviceService(options);
}
