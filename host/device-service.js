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
  CHANNEL_REACHABILITY,
  INTERFACE_PRESENCES,
  eventGenerationGate,
  migrationVerdict,
} from './session-state.js';
import {
  DeviceModelError,
  aggregateBinding,
  controlVerdict,
  createBindingClue,
  createDevice,
  createEndpoint,
  createEvidenceRef,
  createRun,
  durableIdentityValuesOf,
  isComLocator,
  RUN_OUTCOMES,
  SEMANTIC_CODES,
} from './device-model.js';

const USER_BINDING_CLUE = 'user-binding';

const keyOf = (projectKey, id) => `${projectKey}\u0000${id}`;

const hasUserBindingEvidence = (clues, deviceId) => Array.isArray(clues)
  && clues.some((clue) => clue?.kind === USER_BINDING_CLUE && clue.value === deviceId);

/**
 * 会话 presence 何时代表“设备接口已不可用”。名单同步（`observeSession`）与事件接线
 * （`attachSessionService`）共用这一份判据：
 * - `offline`：明确掉线；
 * - `ambiguous`：端口目录无法唯一匹配，不能据此确认设备身份，控制必须失效；
 * - `suspended`（flashing/resuming）：只是烧录窗口挂起，设备仍在，不能误报离线。
 */
const DISCONNECTING_PRESENCES = Object.freeze(['offline', 'ambiguous']);
const presenceDisconnects = (presence) => DISCONNECTING_PRESENCES.includes(presence);
const sessionChannelStateOf = (session) => session?.channelState ?? session?.state;
const sessionInterfacePresenceOf = (session) => session?.interfacePresence;
const sessionReachabilityOf = (session) => session?.reachability;
const sessionIsPresent = (session) => {
  const channelState = sessionChannelStateOf(session);
  return !presenceDisconnects(sessionInterfacePresenceOf(session))
    && channelState !== 'closed' && channelState !== 'error';
};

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
    reachability: endpoint.reachability,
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
  /** sessionId → 该会话观察到的端点 key 集合（N3：隐式断连时沿它把端点置离线）。 */
  #sessionEndpoints = new Map();
  #sessionGenerations = new Map();
  #sessionDisposers = [];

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

  /**
   * 直接登记一个端点（夹具/未来的被动枚举器用）。
   *
   * N1：`binding:'confirmed'` 不能由调用方一句话写出来——必须有证据（与当前端点
   * 对齐的 `user-binding` 线索，或数量唯一且与设备身份证据匹配的 `device-identity`）。
   * 证据不足时降级为 `candidate`（有 deviceId）或 `ambiguous`（无 deviceId），控制自然被拒。
   */
  addEndpoint(input) {
    const endpoint = createEndpoint(input);
    this.#assertDeviceExists(endpoint.projectKey, endpoint.deviceId);
    const key = keyOf(endpoint.projectKey, endpoint.endpointId);
    if (this.#endpoints.has(key)) {
      throw new DeviceModelError('device/invalid', `端点 ${endpoint.endpointId} 已存在`);
    }
    let stored = endpoint;
    if (endpoint.binding === 'confirmed') {
      const device = endpoint.deviceId === null
        ? undefined
        : this.#devices.get(keyOf(endpoint.projectKey, endpoint.deviceId));
      // B1：冲突/多设备同值是先决拒绝条件，不能因为同时带 user-binding 线索就跳过。
      const status = this.#identityStatus(endpoint.projectKey, endpoint.bindingEvidence);
      const userEvidence = hasUserBindingEvidence(endpoint.bindingEvidence, endpoint.deviceId);
      const valid = !status.conflict && device !== undefined
        && (userEvidence || this.#identityMatchesDevice(endpoint.projectKey, endpoint.bindingEvidence, device));
      if (!valid) {
        const downgraded = status.conflict ? 'ambiguous' : (endpoint.deviceId === null ? 'ambiguous' : 'candidate');
        stored = createEndpoint({
          ...endpoint,
          binding: downgraded,
          ...downgraded === 'ambiguous' ? { deviceId: null } : {},
        });
      } else if (userEvidence) {
        // 明确的用户绑定线索也要在内存绑定表里对齐当前 generation，后续重新枚举才会失效。
        this.#userBindings.set(key, {
          deviceId: endpoint.deviceId,
          generation: endpoint.generation,
          boundAt: endpoint.observedAt ?? this.#now(),
        });
      }
    }
    this.#endpoints.set(key, stored);
    return endpointView(stored);
  }

  /**
   * 端点线索的身份冲突状态（N2/B1）：>1 个不同 `device-identity` 值，或唯一值在项目内
   * 匹配 >1 台设备，都算冲突；冲突时绑定必须是 ambiguous、deviceId:null。
   */
  #identityStatus(projectKey, clues) {
    const values = durableIdentityValuesOf(clues);
    const multiValue = values.length > 1;
    const multiDevice = values.length === 1 && this.#identityMatchCount(projectKey, values[0]) > 1;
    return { values, conflict: multiValue || multiDevice };
  }

  /** 项目里身份证据与该值相同的设备数（N2：>1 即多设备同值冲突）。 */
  #identityMatchCount(projectKey, value) {
    return [...this.#devices.values()].filter((item) => item.projectKey === projectKey
      && item.identityEvidence.some((evidence) => (evidence.kind === 'device-identity' || evidence.kind === 'board-id')
        && evidence.value === value)).length;
  }

  /** 线索里唯一的 device-identity 值是否恰好匹配这一台设备（N2：多值/多台都不算）。 */
  #identityMatchesDevice(projectKey, clues, device) {
    const values = durableIdentityValuesOf(clues);
    if (values.length !== 1) return false;
    const matches = [...this.#devices.values()].filter((item) => item.projectKey === projectKey
      && item.identityEvidence.some((evidence) => (evidence.kind === 'device-identity' || evidence.kind === 'board-id')
        && evidence.value === values[0]));
    return matches.length === 1 && matches[0].deviceId === device.deviceId;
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
    reachability = undefined,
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
    let effectiveDeviceId = deviceId ?? existing?.deviceId ?? null;
    const mergedClues = mergeClues(existing?.bindingEvidence ?? [], clues);
    let crossTargetAmbiguous = false;
    if (existing !== undefined && existing.deviceId !== null && deviceId !== null
      && existing.deviceId !== deviceId) {
      // 同一 endpoint 上出现不同目标身份：不得自动合并（RFC §2.1 身份合并禁令）。
      const migration = migrationVerdict({
        current: { targetDeviceId: existing.deviceId, generation: existing.generation },
        incomingTargetDeviceId: deviceId,
        incomingGeneration: generation,
      });
      if (migration.action === 'ambiguous') {
        crossTargetAmbiguous = true;
        effectiveDeviceId = null;
      }
    }
    const resolved = crossTargetAmbiguous
      ? { binding: 'ambiguous', deviceId: null, evidence: mergedClues }
      : this.#resolveEndpointBinding({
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
      reachability,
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
    // N2/B1：多个不同 device-identity 值或多台设备同值都是线索冲突，先于用户绑定判定。
    const status = this.#identityStatus(projectKey, clues);
    if (status.conflict) {
      return { binding: 'ambiguous', deviceId: null, evidence: clues };
    }
    const user = this.#userBindings.get(keyOf(projectKey, endpointId));
    if (user !== undefined && user.generation === generation && user.deviceId === deviceId) {
      return {
        binding: 'confirmed',
        deviceId,
        evidence: mergeClues(clues, [createBindingClue({ kind: USER_BINDING_CLUE, value: deviceId, source: 'user' })]),
      };
    }
    const identity = status.values.length === 1 ? status.values[0] : null;
    if (identity !== null) {
      const matches = [...this.#devices.values()].filter((device) => device.projectKey === projectKey
        && device.identityEvidence.some((item) => (item.kind === 'device-identity' || item.kind === 'board-id') && item.value === identity));
      if (matches.length > 1) {
        // 多台设备共享同一身份值：不能静默取第一台，判 ambiguous。
        return { binding: 'ambiguous', deviceId: null, evidence: clues };
      }
      if (matches.length === 1) {
        return { binding: 'confirmed', deviceId: matches[0].deviceId, evidence: clues };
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
    const updated = [];
    for (const endpointId of endpointIds) {
      const key = keyOf(device.projectKey, endpointId);
      const endpoint = this.#endpoints.get(key);
      if (endpoint === undefined) {
        throw new DeviceModelError('device/not-found', `端点 ${endpointId} 不存在`);
      }
      if (!entryVisible(endpoint, resolvedScope)) {
        throw new DeviceModelError('device/not-found', `端点 ${endpointId} 不在当前作用域`);
      }
      // B1：冲突/多匹配用“端点既有线索 + 本次证据”的合并结果判定，先于 userConfirmed。
      const mergedClues = mergeClues(endpoint.bindingEvidence, clues);
      const status = this.#identityStatus(device.projectKey, mergedClues);
      const identityConflict = status.conflict;
      const durableMatch = !identityConflict
        && this.#identityMatchesDevice(device.projectKey, mergedClues, device);
      if (userConfirmed === true && !identityConflict) {
        if (endpoint.present !== true) {
          throw new DeviceModelError('device/offline', `端点 ${endpointId} 当前不可达，不能确认绑定`);
        }
        this.#userBindings.set(key, {
          deviceId: device.deviceId,
          generation: endpoint.generation,
          boundAt: moment,
        });
      } else if (identityConflict) {
        // 冲突状态下不保留旧的用户确认：后续复核必须重新走用户绑定。
        this.#userBindings.delete(key);
      }
      const binding = endpoint.present !== true
        ? 'offline'
        : identityConflict ? 'ambiguous'
          : userConfirmed === true || durableMatch ? 'confirmed' : 'candidate';
      const nextEvidence = userConfirmed === true && !identityConflict
        ? mergeClues(endpoint.bindingEvidence, [createBindingClue({ kind: USER_BINDING_CLUE, value: device.deviceId, source: 'user' })])
        : mergedClues;
      const next = createEndpoint({
        ...endpoint,
        binding,
        deviceId: binding === 'ambiguous' ? null : device.deviceId,
        bindingEvidence: nextEvidence,
        observedAt: moment,
        source: userConfirmed === true && !identityConflict ? 'host:user-binding' : 'host:binding',
      });
      this.#endpoints.set(key, next);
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
    // 三轴分离：直接消费会话新轴（channelState / reachability / interfacePresence），
    // 不再从旧 state+presence 反推；烧录挂起/SSH/深睡互不覆盖。
    const channelState = sessionChannelStateOf(session);
    const reachability = sessionReachabilityOf(session);
    const interfacePresence = sessionInterfacePresenceOf(session);
    if (!CHANNEL_REACHABILITY.includes(reachability)) {
      throw new DeviceModelError('device/invalid', '会话投影缺少合法的 Channel.reachability 轴');
    }
    if (!INTERFACE_PRESENCES.includes(interfacePresence)) {
      throw new DeviceModelError('device/invalid', '会话投影缺少合法的 interfacePresence 轴');
    }
    if (typeof channelState !== 'string' || channelState === '') {
      throw new DeviceModelError('device/invalid', '会话投影缺少 Channel.state 轴');
    }
    const generation = Number.isInteger(session.generation) ? session.generation : undefined;
    const key = keyOf(project, endpointId);
    const trackedGeneration = this.#sessionGenerations.get(sessionId);
    if (Number.isInteger(generation) && Number.isInteger(trackedGeneration) && generation < trackedGeneration) {
      const existing = this.#endpoints.get(key);
      return existing === undefined ? null : endpointView(existing);
    }
    if (Number.isInteger(generation)) this.#sessionGenerations.set(sessionId, generation);
    const present = sessionIsPresent(session);
    // 同一端点可能被新会话重新观察到（换会话 id 重连）：把归属从旧会话移给当前会话，
    // 避免旧会话 id 之后被当成"消失"而立即把刚重连的端点再次隐式断连。
    for (const [otherSessionId, otherKeys] of [...this.#sessionEndpoints.entries()]) {
      if (otherSessionId === sessionId) continue;
      otherKeys.delete(key);
      if (otherKeys.size === 0) this.#sessionEndpoints.delete(otherSessionId);
    }
    let tracked = this.#sessionEndpoints.get(sessionId);
    if (tracked === undefined) {
      tracked = new Set();
      this.#sessionEndpoints.set(sessionId, tracked);
    }
    tracked.add(key);
    const observed = this.observeEndpoint({
      projectKey: project,
      endpointId,
      kind: 'serial',
      locator,
      bindingEvidence: evidence,
      present,
      reachability,
      observedAt: moment,
      source: `session:${sessionId}`,
    });
    if (present) {
      // 同一 Channel 重连后权威代次前进（gen2→gen3）：在真实会话观察路径推进该
      // Channel 的投影代次，后续同 Channel 离线/观测按新代次接受而不是判 future。
      if (Number.isInteger(generation) && observed.deviceId !== null && observed.deviceId !== undefined) {
        const device = this.#devices.get(keyOf(project, observed.deviceId));
        if (device !== undefined) this.#projectionFor(device).advanceGeneration(generation, sessionId);
      }
      return observed;
    }
    // 会话明确处于 offline/ambiguous/error 等不可用轴时，端点保持离线并让设备投影失效。
    const reason = channelState === 'error'
      ? 'session-error'
      : interfacePresence === 'offline' ? 'session-offline'
        : interfacePresence === 'ambiguous' ? 'session-ambiguous' : 'session-closed';
    this.#disconnectEndpointByKey(key, { at: moment, reason, generation, channelKey: sessionId });
    return endpointView(this.#endpoints.get(key));
  }

  /** 沿 key 把一个端点置离线；若它连着设备，走 disconnectDevice 让全部端点与六轴一起失效。 */
  #disconnectEndpointByKey(key, { at, reason = 'disconnected', generation = undefined, channelKey = undefined } = {}) {
    const endpoint = this.#endpoints.get(key);
    if (endpoint === undefined) return null;
    const moment = at === undefined ? this.#now() : at;
    if (endpoint.deviceId !== null && endpoint.deviceId !== undefined) {
      const device = this.#devices.get(keyOf(endpoint.projectKey, endpoint.deviceId));
      if (device !== undefined) {
        return this.disconnectDevice({
          scope: { level: 'project', projectKey: device.projectKey },
          deviceId: device.deviceId,
          at: moment,
          reason,
          generation,
          channelKey,
        });
      }
    }
    if (endpoint.present === false && endpoint.binding === 'offline') return endpointView(endpoint);
    const next = createEndpoint({
      ...endpoint,
      binding: 'offline',
      present: false,
      reachability: 'offline',
      observedAt: moment,
      source: 'host:disconnect',
    });
    this.#endpoints.set(key, next);
    return endpointView(next);
  }

  /**
   * 显式/隐式的会话终止（关闭、串口断开、presence offline）：把该会话观察到的端点全部置离线，
   * 端点所属设备投影 disconnect、绑定降级 offline，控制随即被拒。
   *
   * @param {string} sessionId
   * @param {{ at?: number, reason?: string }} [options]
   */
  handleSessionDisconnected(sessionId, { at, reason = 'session-closed', generation = undefined } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return [];
    const tracked = this.#sessionEndpoints.get(sessionId);
    if (tracked === undefined) return [];
    const moment = at === undefined ? this.#now() : at;
    const results = [];
    for (const key of [...tracked]) {
      const view = this.#disconnectEndpointByKey(key, { at: moment, reason, generation, channelKey: sessionId });
      if (view !== null) results.push(view);
    }
    this.#sessionEndpoints.delete(sessionId);
    return results;
  }

  /** generation 门：过期事件丢弃；未来代次（相对权威 Channel 代次）也拒绝写当前投影。 */
  #eventGenerationAccepted(sessions, event) {
    const sessionId = typeof event?.sessionId === 'string' && event.sessionId !== '' ? event.sessionId : null;
    if (sessionId === null) return false;
    const generation = event?.generation;
    if (!Number.isInteger(generation)) return true;
    let authority = null;
    if (typeof sessions?.channelGenerationOf === 'function') {
      try {
        const value = sessions.channelGenerationOf(sessionId);
        if (Number.isInteger(value) && value >= 0) authority = value;
      } catch {
        authority = null;
      }
    }
    const tracked = this.#sessionGenerations.get(sessionId);
    const current = authority !== null ? authority : (Number.isInteger(tracked) ? tracked : null);
    if (current !== null) {
      const verdict = eventGenerationGate(current, generation);
      if (!verdict.accept) return false;
    }
    this.#sessionGenerations.set(sessionId, generation);
    return true;
  }

  /**
   * N3：把会话服务的生命周期事件接到设备模型（会话关闭/断开 → 端点 offline + 六轴失效）。
   * 返回取消函数；服务缺这些钩子时静默返回空取消函数（旧测试桩兼容）。
   */
  attachSessionService(sessions) {
    if (sessions === null || typeof sessions !== 'object') return () => {};
    const disposers = [];
    if (typeof sessions.onSessionEnd === 'function') {
      disposers.push(sessions.onSessionEnd((event) => {
        // session-closed 只是观测边界：不置 offline、不清六轴；只做过期/未来代次过滤。
        if (!this.#eventGenerationAccepted(sessions, event)) return;
      }));
    }
    if (typeof sessions.onSessionPresence === 'function') {
      disposers.push(sessions.onSessionPresence((event) => {
        if (!this.#eventGenerationAccepted(sessions, event)) return;
        const sessionId = event.sessionId;
        if (Number.isInteger(event.generation)) {
          this.#advanceSessionChannelGeneration(sessionId, event.generation);
        }
        const interfacePresence = typeof event.interfacePresence === 'string'
          ? event.interfacePresence
          : event.presence;
        if (presenceDisconnects(interfacePresence)) {
          this.handleSessionDisconnected(sessionId, {
            at: this.#now(),
            reason: typeof event.reason === 'string' && event.reason !== ''
              ? event.reason
              : `session-${interfacePresence}`,
            generation: Number.isInteger(event.generation) ? event.generation : undefined,
          });
        }
      }));
    }
    const dispose = () => {
      for (const off of disposers) {
        try {
          if (typeof off === 'function') off();
        } catch {
          // 取消订阅失败不影响设备模型。
        }
      }
    };
    this.#sessionDisposers.push(dispose);
    return dispose;
  }

  /** 按该会话已跟踪端点的设备推进对应 Channel 的投影代次。 */
  #advanceSessionChannelGeneration(sessionId, generation) {
    const tracked = this.#sessionEndpoints.get(sessionId);
    if (tracked === undefined) return;
    for (const key of tracked) {
      const endpoint = this.#endpoints.get(key);
      if (endpoint === undefined || endpoint.deviceId === null || endpoint.deviceId === undefined) continue;
      const device = this.#devices.get(keyOf(endpoint.projectKey, endpoint.deviceId));
      if (device === undefined) continue;
      this.#projectionFor(device).advanceGeneration(generation, sessionId);
    }
  }

  /** 释放 attachSessionService 注册的监听（组合根收尾用）。 */
  dispose() {
    while (this.#sessionDisposers.length > 0) {
      const dispose = this.#sessionDisposers.pop();
      dispose();
    }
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
  disconnectDevice({ scope, deviceId, at, reason = 'disconnected', generation = undefined, channelKey = undefined } = {}) {
    const resolvedScope = requireScope(scope);
    const device = this.#resolveDevice(deviceId, resolvedScope);
    const moment = at === undefined ? this.#now() : at;
    for (const endpoint of this.#endpointsFor(device.projectKey, device.deviceId)) {
      const next = createEndpoint({
        ...endpoint,
        binding: 'offline',
        present: false,
        reachability: 'offline',
        observedAt: moment,
        source: 'host:disconnect',
      });
      this.#endpoints.set(keyOf(endpoint.projectKey, endpoint.endpointId), next);
    }
    const projection = this.#projectionFor(device);
    const hasChannel = typeof channelKey === 'string' && channelKey !== '';
    if (Number.isInteger(generation) && hasChannel) {
      // 真实断连路径显式推进该 Channel 的投影代次（同 Channel gen2→gen4）；旧代次
      // 仍由 disconnect 的 generation 门按 stale 丢弃。
      projection.advanceGeneration(generation, channelKey);
    }
    projection.disconnect({
      at: moment,
      reason,
      ...Number.isInteger(generation) ? { generation } : {},
      ...hasChannel ? { channelKey } : {},
    });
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
  observeAxis({
    scope,
    deviceId,
    axis,
    value,
    source,
    observedAt,
    ttlMs,
    unavailableReason,
    generation = undefined,
    channelKey = undefined,
  } = {}) {
    const resolvedScope = requireScope(scope);
    const device = this.#resolveDevice(deviceId, resolvedScope);
    return this.#projectionFor(device).observe(axis, {
      value,
      source,
      ...observedAt === undefined ? {} : { observedAt },
      ...ttlMs === undefined ? {} : { ttlMs },
      ...unavailableReason === undefined ? {} : { unavailableReason },
      ...Number.isInteger(generation) ? { generation } : {},
      ...typeof channelKey === 'string' && channelKey !== '' ? { channelKey } : {},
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
    // 只有调用方真的给了会话名单时才观察/推断关闭；没给（undefined）不能把"没提供"当成全关了。
    if (!Array.isArray(sessions)) return;
    const seenSessionIds = new Set();
    for (const session of sessions) {
      if (session === null || typeof session !== 'object') continue;
      if (typeof session.id === 'string' && session.id !== '') seenSessionIds.add(session.id);
      const projectKey = typeof session.project === 'string' && session.project !== '' ? session.project : scope.projectKey;
      // 只有串口会话能变成 serial 端点；SSH 不是设备接口。
      if (session.sessionType !== undefined && session.sessionType !== 'serial') continue;
      this.observeSession({ projectKey, session, at });
    }
    // 会话从名单里消失只是观测边界（session-closed），不等于设备物理离线：
    // 不置 offline、不清六轴；真正的 offline/ambiguous 由 presence 事件或显式 disconnect 驱动。
    for (const sessionId of [...this.#sessionEndpoints.keys()]) {
      if (seenSessionIds.has(sessionId)) continue;
      this.#sessionEndpoints.delete(sessionId);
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
  listDevices({ scope, sessions, now } = {}) {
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
  deviceState({ scope, deviceId, sessions, now } = {}) {
    const resolvedScope = requireScope(scope);
    const at = now === undefined ? this.#now() : now;
    this.#syncSessions({ scope: resolvedScope, sessions, at });
    const device = this.#resolveDevice(deviceId, resolvedScope);
    return this.deviceView(device, resolvedScope, { now: at });
  }

  /**
   * 控制前的身份/代次/目标复核：
   * - 只有 confirmed 绑定放行（现状重取，不缓存）；
   * - 复核 confirmed 端点的证据仍成立（N1/N2：冲突或凭空 confirmed 一律降级并拒绝）；
   * - 给了 `generation`/`expectedGeneration`（或 `endpointId`）时复核端点代次未变；
   * - `target` 轴必须 `reachable`（absent → `device/target-absent`，unknown/stale → `device/stale`）。
   *
   * @throws {DeviceModelError} 码在既有 `device/` 族
   */
  requireControl({ scope, deviceId, endpointId, generation, expectedGeneration, sessions, now } = {}) {
    const resolvedScope = requireScope(scope);
    const at = now === undefined ? this.#now() : now;
    const view = this.deviceState({ scope: resolvedScope, deviceId, sessions, now: at });
    if (view.control.allowed !== true) {
      throw new DeviceModelError(
        view.control.code,
        `设备 ${deviceId} 的绑定是 ${view.binding}，不能执行依赖确定身份的控制`,
        { deviceId, binding: view.binding, reason: view.control.reason },
      );
    }
    for (const endpoint of view.endpoints) {
      if (endpoint.binding !== 'confirmed') continue;
      const key = keyOf(endpoint.projectKey, endpoint.endpointId);
      const device = this.#devices.get(keyOf(endpoint.projectKey, endpoint.deviceId));
      // B1：用户绑定分支同样先复核端点 bindingEvidence 的冲突/多匹配。
      const status = this.#identityStatus(endpoint.projectKey, endpoint.bindingEvidence);
      const userBinding = this.#userBindings.get(key);
      const userBindingValid = !status.conflict
        && userBinding !== undefined
        && userBinding.deviceId === endpoint.deviceId
        && userBinding.generation === endpoint.generation
        && hasUserBindingEvidence(endpoint.bindingEvidence, endpoint.deviceId);
      const valid = device !== undefined && !status.conflict
        && (userBindingValid || this.#identityMatchesDevice(endpoint.projectKey, endpoint.bindingEvidence, device));
      if (!valid) {
        const downgraded = createEndpoint({
          ...endpoint,
          binding: status.conflict ? 'ambiguous' : (endpoint.deviceId === null ? 'ambiguous' : 'candidate'),
          ...status.conflict ? { deviceId: null } : {},
          source: 'host:control-recheck',
        });
        this.#endpoints.set(key, downgraded);
        this.#userBindings.delete(key);
        throw new DeviceModelError(
          'device/ambiguous',
          `设备 ${deviceId} 的端点 ${endpoint.endpointId} 绑定证据复核失败，不能执行控制`,
          {
            deviceId,
            endpointId: endpoint.endpointId,
            reason: status.conflict ? 'identity-conflict' : 'binding-recheck-failed',
          },
        );
      }
    }
    const expected = generation ?? expectedGeneration;
    if (endpointId !== undefined || expected !== undefined) {
      const targets = endpointId === undefined
        ? view.endpoints
        : view.endpoints.filter((endpoint) => endpoint.endpointId === endpointId);
      if (targets.length === 0) {
        throw new DeviceModelError(
          'device/target-absent',
          `设备 ${deviceId} 没有端点 ${String(endpointId)}`,
          { deviceId, endpointId, reason: 'endpoint-missing' },
        );
      }
      for (const endpoint of targets) {
        if (endpoint.binding !== 'confirmed') {
          throw new DeviceModelError(
            'device/ambiguous',
            `设备 ${deviceId} 的端点 ${endpoint.endpointId} 当前绑定是 ${endpoint.binding}`,
            { deviceId, endpointId: endpoint.endpointId, binding: endpoint.binding, reason: 'binding-not-confirmed' },
          );
        }
        if (expected !== undefined && endpoint.generation !== expected) {
          throw new DeviceModelError(
            'device/stale',
            `端点 ${endpoint.endpointId} 的 generation 已变（期望 ${expected}，实际 ${endpoint.generation}）`,
            {
              deviceId,
              endpointId: endpoint.endpointId,
              expectedGeneration: expected,
              generation: endpoint.generation,
              reason: 'generation-mismatch',
            },
          );
        }
      }
    }
    const target = view.axes?.target;
    if (target?.value !== 'reachable') {
      throw new DeviceModelError(
        target?.value === 'absent' ? SEMANTIC_CODES.target_absent : SEMANTIC_CODES.stale,
        `设备 ${deviceId} 的目标当前不可达（${target?.value ?? 'unknown'}）`,
        {
          deviceId,
          target: target?.value ?? 'unknown',
          reason: target?.unavailableReason ?? 'target-unreachable',
        },
      );
    }
    return view;
  }

  /* ─────────────────────────── 运行与证据 ─────────────────────────── */

  #evidenceRefsOf(evidenceRefs, projectKey = null) {
    if (!Array.isArray(evidenceRefs)) {
      throw new DeviceModelError('device/evidence-invalid', 'evidenceRefs 必须是数组');
    }
    return evidenceRefs.map((ref) => {
      const normalized = createEvidenceRef({ projectKey, ...ref });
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
      evidenceRefs: this.#evidenceRefsOf(evidenceRefs, resolved[0].projectKey),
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
    const merged = [...run.evidenceRefs, ...this.#evidenceRefsOf(evidenceRefs, run.projectKey)];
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
