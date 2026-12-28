/**
 * 会话观测数据源：把串口/SSH 会话投影与 debug-tool-service 的只读会话状态合成
 * 一份供 `sessions.list` 与 `/events sessions.reset` 共用的观测视图。
 *
 * - 串口/SSH 条目仍来自 `sessions.listSessions({scope})`（唯一数据源，动作层不另筛）；
 * - debug 会话来自 `debugTools.listSessionObservations({scope})`（只读内存投影，不触碰
 *   适配器/进程/目标），在 `debugSessions` 中增列，并合入 `sessions` 里同一条 debug 行；
 *   Registry 缺席或替身服务未登记行时按同一投影补一条只读运行期行，保证观测不丢；
 * - 跨项目按 `entryVisible` 既有口径过滤：项目级只显示本项目可见会话，global 才列全部；
 * - 不含宿主绝对路径、探针定位器或适配器句柄。
 *
 * L3：只 import L0。
 */

import { entryVisible, requireScope } from './project-scope.js';

/**
 * 读取 debug-tool-service 的只读会话观测列表。
 * 老服务/桩服务没有该方法时返回 null（调用方保持既有返回形状，不伪造空数组）；
 * 有该方法时返回按 scope 过滤后的数组。
 *
 * @param {object | null | undefined} debugTools
 * @param {object} scope 令牌给出的作用域描述
 * @returns {Array<object> | null}
 */
export function debugObservationsOf(debugTools, scope) {
  if (debugTools === null || debugTools === undefined
    || typeof debugTools.listSessionObservations !== 'function') return null;
  const resolved = requireScope(scope);
  const listed = debugTools.listSessionObservations({ scope: resolved });
  if (!Array.isArray(listed)) return [];
  return listed.filter((row) => (
    row !== null
    && typeof row === 'object'
    && typeof row.sessionId === 'string'
    && row.sessionId !== ''
    && entryVisible({ projectKey: row.projectKey }, resolved)
  ));
}

/** debug 会话的只读观测字段：合入运行期行或补建行时共用同一份键。 */
function debugFieldsOf(observation, baseAgent = null) {
  return {
    sessionId: observation.sessionId,
    deviceRef: observation.deviceRef ?? null,
    probeRef: observation.probeRef ?? null,
    state: observation.state,
    generation: observation.generation,
    cpu: observation.cpu ?? Object.freeze({ state: 'unknown', halted: false }),
    cpuHalted: observation.cpuHalted === true,
    link: observation.link ?? Object.freeze({ state: 'unknown' }),
    occupancy: observation.occupancy ?? 'unknown',
    stale: observation.stale === true,
    agent: observation.agent ?? baseAgent ?? null,
    owner: observation.owner ?? null,
    takeover: observation.takeover ?? null,
  };
}

function debugPresenceOf(observation, fallback = 'unknown') {
  if (observation.state === 'open') return observation.link?.state === 'offline' ? 'offline' : 'online';
  if (observation.state === 'closed') return 'offline';
  return fallback;
}

/** 把观测投影合入已存在的 debug 运行期投影行，不丢原行已有的串口/SSH 公共字段。 */
function mergeDebugRow(row, observation) {
  return {
    ...row,
    ...debugFieldsOf(observation, row.agent ?? null),
    // state/generation/link 以 debug 会话的权威记录为准；其余公共字段保持原样。
    state: observation.state ?? row.state,
    presence: debugPresenceOf(observation, row.presence ?? 'unknown'),
    reachability: observation.link?.state ?? row.reachability,
    interfacePresence: observation.link?.state ?? row.interfacePresence,
    ...observation.generation === undefined ? {} : { generation: observation.generation },
  };
}

/** Registry 缺席/替身服务未提供运行期行时，按同一口径补一条只读 debug 行。 */
function synthesizedDebugRow(observation) {
  const devSessionId = observation.devSessionId ?? observation.sessionId;
  const projectKey = observation.projectKey ?? null;
  const linkState = observation.link?.state ?? 'unknown';
  const owner = observation.owner ?? null;
  return {
    id: observation.sessionId,
    devSessionId,
    workspaceDevSessionId: devSessionId,
    channelId: observation.channelId ?? `${observation.sessionId}:debug`,
    source: 'debug',
    endpointId: `debug:${observation.sessionId}`,
    targetDeviceId: observation.deviceRef ?? null,
    executionHostId: null,
    projectKey,
    sessionType: 'debug',
    name: observation.sessionId,
    project: projectKey,
    openedBy: owner?.actor === 'human' ? 'human' : 'agent',
    openedAt: observation.openedAt ?? null,
    presence: observation.state === 'open'
      ? (linkState === 'offline' ? 'offline' : 'online')
      : 'unknown',
    reachability: linkState,
    interfacePresence: linkState,
    active: false,
    unread: false,
    kind: 'unknown',
    ...debugFieldsOf(observation),
  };
}

/**
 * 将 debug 观测列表并入 `sessions.listSessions({scope})` 的结果。
 * `debugSessions` 为 null（服务不支持）时原样返回，保持旧返回形状。
 *
 * @param {Array<object>} sessions
 * @param {Array<object> | null} debugSessions
 * @returns {Array<object>}
 */
export function mergeDebugSessionObservations(sessions, debugSessions) {
  if (debugSessions === null || debugSessions === undefined) return sessions;
  const base = Array.isArray(sessions) ? sessions : [];
  if (debugSessions.length === 0) return base;
  const bySessionId = new Map();
  for (const observation of debugSessions) bySessionId.set(observation.sessionId, observation);
  const merged = [];
  const emitted = new Set();
  for (const row of base) {
    const isDebugRow = row !== null && typeof row === 'object'
      && (row.sessionType === 'debug' || row.source === 'debug');
    const observation = isDebugRow
      ? (bySessionId.get(row.id) ?? bySessionId.get(row.sessionId) ?? null)
      : null;
    if (observation !== null && observation !== undefined) {
      merged.push(mergeDebugRow(row, observation));
      emitted.add(observation.sessionId);
    } else {
      merged.push(row);
    }
  }
  for (const observation of debugSessions) {
    if (emitted.has(observation.sessionId)) continue;
    merged.push(synthesizedDebugRow(observation));
  }
  return merged;
}

/**
 * 统一观测出口：`sessions.list` 与 `/events sessions.reset` 都从这里取同一份
 * `{ sessions, debugSessions }`，避免两处各自拼投影出现口径漂移。
 * `debugTools` 不支持观测时 `debugSessions` 为 null 且 `sessions` 保持原样。
 *
 * @param {Array<object>} sessions
 * @param {object | null | undefined} debugTools
 * @param {object} scope
 * @returns {{ sessions: Array<object>, debugSessions: Array<object> | null }}
 */
export function observeSessionsWithDebug(sessions, debugTools, scope) {
  const debugSessions = debugObservationsOf(debugTools, scope);
  return {
    sessions: mergeDebugSessionObservations(sessions, debugSessions),
    debugSessions,
  };
}
