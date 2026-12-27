/**
 * 明窗持久会话与连接轮次（核心状态机，PR-1）。
 *
 * 产品定案（B、A）：
 *  -「项目 + 可信对象」唯一的是**对象归属与默认会话**，不限制主题会话数量；
 *  - 每个主题会话有自己的稳定 `devSessionId` 与独立轮次序列，默认会话是该对象的隐式默认主题；
 *  - 连接建立后其归属的主题会话固定不变；无主题新连接只续默认会话；
 *  - 摘要（会话/轮次/事件/缺口）默认永久保留；原始日志裁剪只往轮次追加 gap 标记，绝不删除摘要；
 *  - Host 重启把未结束（active）轮次标成 `interrupted`，历史与归档仍可读，不恢复控制权。
 *
 * 落盘格式：`<storageRoot>/persistent-sessions.json`（版本 2，同步原子替换写入）。
 * 旧版（v1，无主题字段）加载时幂等迁移：保留原 devSessionId 与全部轮次/事件，不自动合并到同一对象，
 * 同对象第一条成为默认会话，其余保留为独立旧主题会话。
 *
 * L3：只 import L0–L3（project-scope / port-catalog）与 Node 标准库。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { entryVisible } from './project-scope.js';
import { isStrongPortIdentity, normalizeRequestedIdentity } from './port-catalog.js';

export const PERSISTENT_SESSIONS_VERSION = 2;

const ROLES = Object.freeze(['serial', 'ssh']);

/** 持久会话领域错误（code 走既有 session/* 族）。 */
export class PersistentSessionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PersistentSessionError';
    this.code = code;
    this.details = details;
  }
}

/**
 * 持久会话文件位置：落在 logsDir 的同级根（真实主机 SKYLIGHT_HOME 根）。
 * 只经 Host 组合根传入已解析的 logs 目录，不在这里另接存储目录。
 */
export function persistentSessionFilePath({ logsDir } = {}) {
  if (typeof logsDir !== 'string' || logsDir.trim() === '') {
    throw new TypeError('persistentSessionFilePath requires logsDir');
  }
  return join(dirname(logsDir), 'persistent-sessions.json');
}

/**
 * 串口对象身份：
 *  - 显式已确认 targetDeviceId 优先（serial-target）；
 *  - 强稳定身份（非 COM、非空）归一后成对象键（serial-stable）；COM 只作定位，不参与身份；
 *  - 身份不明 → 每次打开的独立临时键（ephemeral），不猜测合并、不跨读。
 */
export function persistentSerialIdentity({ stableId = null, targetDeviceId = null } = {}) {
  const explicitTarget = typeof targetDeviceId === 'string' && targetDeviceId.trim() !== ''
    ? targetDeviceId.trim()
    : null;
  if (explicitTarget !== null) {
    return {
      identityKind: 'serial-target',
      identityTrusted: true,
      objectKey: `serial:target:${explicitTarget}`,
    };
  }
  const normalized = normalizeRequestedIdentity(typeof stableId === 'string' ? stableId : null);
  if (normalized !== null && isStrongPortIdentity(normalized)) {
    return {
      identityKind: 'serial-stable',
      identityTrusted: true,
      objectKey: `serial:stable:${normalized}`,
    };
  }
  return {
    identityKind: 'ephemeral',
    identityTrusted: false,
    objectKey: `temp:serial:${randomBytes(8).toString('hex')}`,
  };
}

/**
 * SSH 对象身份：可信主机身份 + 账号（不含项目键——项目隔离在会话键与 devSessionId 里）。
 * 有已校验 host key 指纹时用指纹绑定主机；缺主机/账号时退化为独立临时键。
 */
export function persistentSshIdentity({ host = '', port = 22, user = '', hostKeyFingerprint = null } = {}) {
  const hostText = typeof host === 'string' ? host.trim().toLowerCase() : '';
  const userText = typeof user === 'string' ? user.trim() : '';
  if (hostText === '' || userText === '') {
    return {
      identityKind: 'ephemeral',
      identityTrusted: false,
      objectKey: `temp:ssh:${randomBytes(8).toString('hex')}`,
    };
  }
  const portNumber = Number.isInteger(port) && port > 0 ? port : 22;
  const fingerprint = typeof hostKeyFingerprint === 'string' && hostKeyFingerprint.trim() !== ''
    ? hostKeyFingerprint.trim()
    : null;
  return {
    identityKind: 'ssh-account',
    identityTrusted: true,
    objectKey: fingerprint === null
      ? `ssh:acct:${userText}@${hostText}:${portNumber}`
      : `ssh:fp:${userText}@${fingerprint}`,
  };
}

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function derivePersistentSessionId(projectKey, objectKey, topicId) {
  const suffix = topicId === 'default' ? 'default' : `topic:${topicId}`;
  return `ps_${sha256Hex(`${projectKey}\u0000${objectKey}\u0000${suffix}`).slice(0, 24)}`;
}

function newRoundId() {
  return `run_${randomBytes(8).toString('hex')}`;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeArchive(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : null;
  if (sessionId === null) return null;
  return {
    sessionId,
    channelId: typeof raw.channelId === 'string' && raw.channelId !== '' ? raw.channelId : null,
    archiveId: typeof raw.archiveId === 'string' && raw.archiveId !== '' ? raw.archiveId : null,
    directoryName: typeof raw.directoryName === 'string' && raw.directoryName !== '' ? raw.directoryName : null,
  };
}

function eventSourceOf(actor, actorKind, agent) {
  const declared = actorKind === 'device' || actorKind === 'system' ? actorKind : null;
  if (declared !== null) return declared;
  if (actor === 'agent' || (typeof agent === 'string' && agent !== '')) return 'agent';
  if (actor === 'human') return 'human';
  return 'system';
}

function normalizeEvent(raw, index) {
  const actor = raw?.actor === 'human' || raw?.actor === 'agent' ? raw.actor : null;
  const actorKind = typeof raw?.actorKind === 'string' ? raw.actorKind : null;
  const agent = typeof raw?.agent === 'string' && raw.agent !== '' ? raw.agent : null;
  const event = {
    seq: Number.isInteger(raw?.seq) ? raw.seq : index + 1,
    at: Number.isFinite(raw?.at) ? raw.at : 0,
    kind: typeof raw?.kind === 'string' && raw.kind !== '' ? raw.kind : 'event',
    generation: Number.isInteger(raw?.generation) ? raw.generation : 0,
    actor,
    actorKind,
    agent,
    clientId: raw?.clientId ?? null,
    detail: raw?.detail ?? null,
    source: ['agent', 'device', 'system', 'human'].includes(raw?.source)
      ? raw.source
      : eventSourceOf(actor, actorKind, agent),
  };
  if (typeof raw?.pruneReason === 'string') event.pruneReason = raw.pruneReason;
  if (typeof raw?.directoryName === 'string') event.directoryName = raw.directoryName;
  return event;
}

function normalizeOperator(raw, fallbackAt = 0) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((item) => typeof item === 'string' && item !== '')
    : (typeof raw.action === 'string' && raw.action !== '' ? [raw.action] : ['open']);
  return {
    actor: raw.actor === 'agent' ? 'agent' : 'human',
    kind: typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : null,
    agent: typeof raw.agent === 'string' && raw.agent !== '' ? raw.agent : null,
    clientId: raw.clientId ?? null,
    firstAt: Number.isFinite(raw.firstAt) ? raw.firstAt : fallbackAt,
    lastAt: Number.isFinite(raw.lastAt) ? raw.lastAt : fallbackAt,
    actions,
  };
}

function normalizeRound(raw, { session, projectKey, topicId }) {
  const events = Array.isArray(raw?.events)
    ? raw.events.map((event, index) => normalizeEvent(event, index))
    : [];
  const operators = [];
  if (Array.isArray(raw?.operators)) {
    for (const item of raw.operators) {
      const op = normalizeOperator(item, Number.isFinite(raw?.openedAt) ? raw.openedAt : 0);
      if (op === null) continue;
      const duplicate = operators.find((existing) => operatorKey(existing) === operatorKey(op));
      if (duplicate === undefined) operators.push(op);
      else {
        duplicate.actions = [...new Set([...duplicate.actions, ...op.actions])];
        duplicate.lastAt = Math.max(duplicate.lastAt, op.lastAt);
      }
    }
  }
  const gaps = Array.isArray(raw?.gaps)
    ? raw.gaps.filter((gap) => gap !== null && typeof gap === 'object').map((gap) => ({ ...gap }))
    : [];
  const roundId = typeof raw?.roundId === 'string' && raw.roundId !== ''
    ? raw.roundId
    : (typeof raw?.runId === 'string' && raw.runId !== '' ? raw.runId : newRoundId());
  const runtimeSessionId = typeof raw?.runtimeSessionId === 'string' && raw.runtimeSessionId !== ''
    ? raw.runtimeSessionId
    : roundId;
  const role = ROLES.includes(raw?.role) ? raw.role : session.role;
  const maxSeq = events.reduce((acc, event) => Math.max(acc, Number.isInteger(event.seq) ? event.seq : 0), 0);
  const state = ['active', 'closed', 'interrupted'].includes(raw?.state) ? raw.state : 'closed';
  return {
    roundId,
    runId: roundId,
    roundNumber: Number.isInteger(raw?.roundNumber) && raw.roundNumber >= 1 ? raw.roundNumber : null,
    devSessionId: session.devSessionId,
    projectKey,
    topicId,
    channelId: typeof raw?.channelId === 'string' && raw.channelId !== ''
      ? raw.channelId
      : `${runtimeSessionId}:${role}`,
    runtimeSessionId,
    role,
    state,
    openedAt: Number.isFinite(raw?.openedAt) ? raw.openedAt : session.createdAt,
    closedAt: Number.isFinite(raw?.closedAt) ? raw.closedAt : null,
    closeReason: typeof raw?.closeReason === 'string' ? raw.closeReason : null,
    generation: Number.isInteger(raw?.generation) ? raw.generation : 0,
    reconnects: Number.isInteger(raw?.reconnects) ? raw.reconnects : 0,
    disconnectedAt: Number.isFinite(raw?.disconnectedAt) ? raw.disconnectedAt : null,
    everConnected: raw?.everConnected !== false,
    operators,
    events,
    gaps,
    nextSeq: Number.isInteger(raw?.nextSeq) && raw.nextSeq > maxSeq ? raw.nextSeq : maxSeq + 1,
    archive: normalizeArchive(raw?.archive),
    display: raw?.display !== null && typeof raw?.display === 'object' ? { ...raw.display } : {},
  };
}

function operatorKey(operator) {
  return `${operator.actor ?? ''}\u0000${operator.kind ?? ''}\u0000${operator.agent ?? ''}\u0000${operator.clientId ?? ''}`;
}

function cleanOperatorInput(input) {
  if (input === null || input === undefined || typeof input !== 'object') return null;
  const actor = input.actor === 'agent' ? 'agent' : (input.actor === 'human' ? 'human' : null);
  if (actor === null) return null;
  return {
    actor,
    kind: typeof input.kind === 'string' && input.kind !== '' ? input.kind : null,
    agent: typeof input.agent === 'string' && input.agent !== '' ? input.agent : null,
    clientId: input.clientId ?? null,
  };
}

function addOperator(round, input, actionName, at) {
  const operator = cleanOperatorInput(input);
  if (operator === null) return null;
  const key = operatorKey(operator);
  const existing = round.operators.find((item) => operatorKey(item) === key);
  if (existing === undefined) {
    round.operators.push({
      ...operator,
      firstAt: at,
      lastAt: at,
      actions: [actionName],
    });
  } else {
    existing.lastAt = Math.max(existing.lastAt, at);
    if (!existing.actions.includes(actionName)) existing.actions.push(actionName);
  }
  return operator;
}

function appendEvent(round, {
  kind,
  at,
  generation,
  operator = null,
  detail = null,
  extra = {},
}) {
  const seq = Number.isInteger(round.nextSeq) ? round.nextSeq : 1;
  const actor = operator?.actor ?? null;
  const actorKind = operator?.kind ?? null;
  const agent = operator?.agent ?? null;
  const event = {
    seq,
    at,
    kind,
    generation: Number.isInteger(generation) ? generation : round.generation,
    actor,
    actorKind,
    agent,
    clientId: operator?.clientId ?? null,
    detail: detail ?? null,
    source: eventSourceOf(actor, actorKind, agent),
    ...extra,
  };
  round.events.push(event);
  round.nextSeq = seq + 1;
  return event;
}

export function persistentRoundSummary(round) {
  return {
    roundId: round.roundId,
    runId: round.runId,
    roundNumber: Number.isInteger(round.roundNumber) && round.roundNumber >= 1 ? round.roundNumber : 1,
    devSessionId: round.devSessionId,
    projectKey: round.projectKey,
    topicId: round.topicId ?? null,
    channelId: round.channelId,
    runtimeSessionId: round.runtimeSessionId,
    role: round.role,
    sessionType: round.role,
    state: round.state,
    openedAt: round.openedAt,
    closedAt: round.closedAt,
    closeReason: round.closeReason,
    generation: round.generation,
    reconnects: round.reconnects,
    disconnectedAt: round.disconnectedAt,
    eventCount: round.events.length,
    operators: round.operators.map((operator) => ({
      actor: operator.actor,
      kind: operator.kind ?? null,
      agent: operator.agent ?? null,
      clientId: operator.clientId ?? null,
      actions: Array.isArray(operator.actions) ? [...operator.actions] : [],
    })),
    archive: round.archive === null ? null : {
      sessionId: round.archive.sessionId,
      channelId: round.archive.channelId ?? null,
      archiveId: round.archive.archiveId ?? null,
    },
    gaps: round.gaps.map((gap) => ({ ...gap })),
    gapCount: round.gaps.length,
  };
}

export class PersistentSessionStore {
  #filePath;
  #now;
  #sessions = new Map();
  /** objectMapKey → Set<devSessionId> */
  #objects = new Map();

  constructor({ filePath = null, now = Date.now } = {}) {
    this.#filePath = typeof filePath === 'string' && filePath.trim() !== '' ? filePath : null;
    this.#now = typeof now === 'function' ? now : Date.now;
    if (this.#filePath !== null) this.#load();
  }

  get filePath() {
    return this.#filePath;
  }

  /* ─────────────────────────── 读口 ─────────────────────────── */

  get(devSessionId, { scope = null } = {}) {
    if (typeof devSessionId !== 'string' || devSessionId === '') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    return clone(session);
  }

  list({ scope = null } = {}) {
    return [...this.#sessions.values()]
      .filter((session) => this.#visible(session, scope))
      .sort((left, right) => (left.createdAt - right.createdAt)
        || left.devSessionId.localeCompare(right.devSessionId))
      .map((session) => clone(session));
  }

  getRound(devSessionId, roundId, { scope = null } = {}) {
    if (typeof devSessionId !== 'string' || typeof roundId !== 'string') return null;
    const session = this.#sessions.get(devSessionId);
    if (session === undefined || !this.#visible(session, scope)) return null;
    const round = session.rounds.find((item) => item.roundId === roundId);
    return round === undefined ? null : clone(round);
  }

  /**
   * 解析一次新连接要归属的持久会话：
   *  - 显式 topicSessionId：必须存在、同项目、同角色（归属固定，不按对象键猜）；
   *  - 否则续该对象的默认会话；尚无默认会话时返回 willCreateDefault（由 openRound 原子创建）。
   */
  resolveOpenSession({ projectKey, objectKey = null, topicSessionId = null, role = null } = {}) {
    if (typeof topicSessionId === 'string' && topicSessionId !== '') {
      const session = this.#sessions.get(topicSessionId);
      if (session === undefined) {
        throw new PersistentSessionError('session/topic-not-found', `没有持久主题会话 ${topicSessionId}`);
      }
      if (session.projectKey !== projectKey) {
        throw new PersistentSessionError('session/topic-not-found', `持久主题会话 ${topicSessionId} 属于其他项目`);
      }
      if (role !== null && session.role !== role) {
        throw new PersistentSessionError('session/topic-not-found', `持久主题会话 ${topicSessionId} 不是 ${role} 会话`);
      }
      return {
        session: clone(session),
        devSessionId: session.devSessionId,
        isDefault: session.isDefault,
        willCreateDefault: false,
        topicSessionId: session.devSessionId,
      };
    }
    if (typeof objectKey === 'string' && objectKey !== '') {
      const existing = this.#findDefault(projectKey, objectKey);
      if (existing !== undefined) {
        return {
          session: clone(existing),
          devSessionId: existing.devSessionId,
          isDefault: true,
          willCreateDefault: false,
          topicSessionId: null,
        };
      }
    }
    return {
      session: null,
      devSessionId: null,
      isDefault: true,
      willCreateDefault: true,
      topicSessionId: null,
    };
  }

  /* ─────────────────────────── 写口：轮次 ─────────────────────────── */

  openRound({
    projectKey,
    objectKey = null,
    topicSessionId = null,
    identityKind = 'serial-stable',
    identityTrusted = true,
    role = 'serial',
    targetDeviceId = null,
    executionHostId = null,
    runtimeSessionId,
    channelId = null,
    archive = null,
    display = {},
    operator = null,
    dshSessionId = null,
    generation = 0,
    at = undefined,
  } = {}) {
    if (typeof projectKey !== 'string' || projectKey.trim() === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent session requires projectKey');
    }
    if (typeof runtimeSessionId !== 'string' || runtimeSessionId === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent round requires runtimeSessionId');
    }
    const openedAt = Number.isFinite(at) ? at : this.#now();
    let session;
    if (typeof topicSessionId === 'string' && topicSessionId !== '') {
      const resolved = this.resolveOpenSession({ projectKey, topicSessionId, role });
      session = this.#sessions.get(resolved.devSessionId);
    } else {
      if (typeof objectKey !== 'string' || objectKey === '') {
        throw new PersistentSessionError('session/validation-failed', 'persistent session requires objectKey');
      }
      const existingDefault = this.#findDefault(projectKey, objectKey);
      if (existingDefault !== undefined) {
        session = existingDefault;
      } else {
        session = this.#createSessionRecord({
          projectKey,
          objectKey,
          topicId: 'default',
          topicName: null,
          isDefault: true,
          identityKind,
          identityTrusted,
          role,
          targetDeviceId,
          executionHostId,
          display,
          name: display?.name ?? null,
          at: openedAt,
        });
      }
    }
    const roundId = newRoundId();
    const cleanDisplay = display !== null && typeof display === 'object' ? { ...display } : {};
    const round = {
      roundId,
      runId: roundId,
      roundNumber: session.rounds.length + 1,
      devSessionId: session.devSessionId,
      projectKey,
      topicId: session.topicId,
      channelId: typeof channelId === 'string' && channelId !== ''
        ? channelId
        : `${runtimeSessionId}:${role}`,
      runtimeSessionId,
      role,
      state: 'active',
      openedAt,
      closedAt: null,
      closeReason: null,
      generation: Number.isInteger(generation) ? generation : 0,
      reconnects: 0,
      disconnectedAt: null,
      everConnected: true,
      operators: [],
      events: [],
      gaps: [],
      nextSeq: 1,
      archive: normalizeArchive(archive),
      display: cleanDisplay,
    };
    session.rounds.push(round);
    addOperator(round, operator, 'open', openedAt);
    appendEvent(round, {
      kind: 'opened',
      at: openedAt,
      generation: round.generation,
      operator: cleanOperatorInput(operator),
      detail: null,
    });
    session.display = { ...session.display, ...cleanDisplay };
    if (session.isDefault && typeof cleanDisplay.name === 'string' && cleanDisplay.name.trim() !== '') {
      session.name = cleanDisplay.name.trim();
    }
    if (typeof dshSessionId === 'string' && dshSessionId.trim() !== '') {
      session.lastDshSessionId = dshSessionId.trim();
    }
    session.updatedAt = openedAt;
    this.#save();
    return {
      created: true,
      devSessionId: session.devSessionId,
      roundId,
      session: clone(session),
      round: clone(round),
    };
  }

  /** 手动新建并命名独立主题会话（同一对象下；已有同 topicId 时幂等返回）。 */
  createTopicSession({
    projectKey,
    objectKey = null,
    identityKind = 'serial-stable',
    identityTrusted = true,
    role = 'serial',
    targetDeviceId = null,
    executionHostId = null,
    display = {},
    name,
    topicId = null,
    at = undefined,
  } = {}) {
    if (typeof projectKey !== 'string' || projectKey.trim() === '') {
      throw new PersistentSessionError('session/validation-failed', 'persistent topic requires projectKey');
    }
    const topicName = typeof name === 'string' ? name.trim() : '';
    if (topicName === '') {
      throw new PersistentSessionError('session/validation-failed', '主题会话需要非空名称');
    }
    const created = Number.isFinite(at) ? at : this.#now();
    const resolvedObjectKey = typeof objectKey === 'string' && objectKey !== ''
      ? objectKey
      : `manual:${randomBytes(8).toString('hex')}`;
    const ids = this.#objects.get(this.#objectMapKey(projectKey, resolvedObjectKey));
    if (typeof topicId === 'string' && topicId.trim() !== '' && ids !== undefined) {
      for (const id of ids) {
        const candidate = this.#sessions.get(id);
        if (candidate !== undefined && candidate.topicId === topicId.trim()) {
          return { created: false, session: clone(candidate) };
        }
      }
    }
    const resolvedTopicId = typeof topicId === 'string' && topicId.trim() !== ''
      ? topicId.trim()
      : `topic_${randomBytes(6).toString('hex')}`;
    const session = this.#createSessionRecord({
      projectKey,
      objectKey: resolvedObjectKey,
      topicId: resolvedTopicId,
      topicName,
      isDefault: false,
      identityKind,
      identityTrusted,
      role,
      targetDeviceId,
      executionHostId,
      display: display !== null && typeof display === 'object' ? display : {},
      name: topicName,
      at: created,
    });
    this.#save();
    return { created: true, session: clone(session) };
  }

  attachRound({
    devSessionId = null,
    runtimeSessionId = null,
    projectKey = null,
    actor,
    agent,
    kind,
    clientId,
    eventKind = 'attached',
    actionName = null,
    at = undefined,
  } = {}) {
    const attachedAt = Number.isFinite(at) ? at : this.#now();
    const found = this.#findActiveRound({ devSessionId, runtimeSessionId, projectKey });
    if (found === null) return null;
    const { session, round } = found;
    const operator = { actor, agent, kind, clientId };
    addOperator(round, operator, actionName ?? eventKind, attachedAt);
    appendEvent(round, {
      kind: eventKind,
      at: attachedAt,
      generation: round.generation,
      operator: cleanOperatorInput(operator),
      detail: null,
    });
    session.updatedAt = attachedAt;
    this.#save();
    return {
      created: false,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      session: clone(session),
      round: clone(round),
    };
  }

  /**
   * 运行期会话状态帧 → 当前活跃轮次。
   *  - 旧代次（frame.generation < round.generation）直接丢弃并返回 stale；
   *  - 掉线帧记录 disconnected 并推进权威代次；connected 帧推进代次并累计一次 reconnects；
   *  - 重复 connected 不重复累计；已封轮/不匹配的 runtime 一律拒绝（旧 close 不污染新轮）。
   */
  onRuntimeState({
    runtimeSessionId,
    roundId = null,
    state,
    generation,
    at = undefined,
    detail = null,
  } = {}) {
    const found = this.#findActiveRound({ runtimeSessionId });
    if (found === null) {
      return { accepted: false, reason: 'not-active', stale: true };
    }
    const { session, round } = found;
    if (typeof roundId === 'string' && roundId !== '' && round.roundId !== roundId) {
      const exists = [...this.#sessions.values()].some((entry) =>
        entry.rounds.some((item) => item.roundId === roundId));
      return {
        accepted: false,
        reason: exists ? 'round-mismatch' : 'not-active',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (!Number.isInteger(generation) || generation < round.generation) {
      return {
        accepted: false,
        reason: 'stale-generation',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    const atValue = Number.isFinite(at) ? at : this.#now();
    const eventGeneration = generation;
    if (state === 'connected') {
      if (generation > round.generation) {
        round.generation = generation;
        round.disconnectedAt = null;
        round.connected = true;
        round.reconnects += 1;
        appendEvent(round, { kind: 'reconnected', at: atValue, generation: eventGeneration, detail });
        session.updatedAt = atValue;
        this.#save();
        return {
          accepted: true,
          reconnected: true,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation: round.generation,
        };
      }
      if (round.disconnectedAt !== null) {
        round.disconnectedAt = null;
        round.connected = true;
        round.reconnects += 1;
        appendEvent(round, { kind: 'reconnected', at: atValue, generation: eventGeneration, detail });
        session.updatedAt = atValue;
        this.#save();
        return {
          accepted: true,
          reconnected: true,
          devSessionId: session.devSessionId,
          roundId: round.roundId,
          generation: round.generation,
        };
      }
      return {
        accepted: true,
        duplicate: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (state === 'reconnecting' || state === 'waiting-device' || state === 'error') {
      if (generation > round.generation) round.generation = generation;
      let disconnected = false;
      if (round.disconnectedAt === null) {
        round.disconnectedAt = atValue;
        round.connected = false;
        appendEvent(round, { kind: 'disconnected', at: atValue, generation: round.generation, detail });
        disconnected = true;
      }
      session.updatedAt = atValue;
      this.#save();
      return {
        accepted: true,
        disconnected,
        duplicate: !disconnected,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
        generation: round.generation,
      };
    }
    return {
      accepted: true,
      duplicate: true,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
    };
  }

  /**
   * 封轮（close）。必须命中当前活跃轮次且 runtime/roundId/代次都对得上；
   * 旧 close / 旧代次 / 错配 roundId 一律拒绝，绝不触碰新轮。
   */
  endRound({
    runtimeSessionId = null,
    roundId = null,
    devSessionId = null,
    expectedGeneration = undefined,
    actor,
    agent,
    kind,
    clientId,
    reason = 'closed',
    at = undefined,
  } = {}) {
    const closedAt = Number.isFinite(at) ? at : this.#now();
    let session = null;
    let round = null;
    if (typeof devSessionId === 'string' && devSessionId !== '') {
      session = this.#sessions.get(devSessionId) ?? null;
      if (session === null) return { ok: false, reason: 'not-found', stale: true };
      if (typeof roundId === 'string' && roundId !== '') {
        round = session.rounds.find((item) => item.roundId === roundId) ?? null;
      } else if (typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
        round = [...session.rounds].reverse()
          .find((item) => item.runtimeSessionId === runtimeSessionId && item.state === 'active') ?? null;
      }
    } else if (typeof roundId === 'string' && roundId !== '') {
      for (const candidate of this.#sessions.values()) {
        const match = candidate.rounds.find((item) => item.roundId === roundId);
        if (match !== undefined) {
          session = candidate;
          round = match;
          break;
        }
      }
    } else if (typeof runtimeSessionId === 'string' && runtimeSessionId !== '') {
      const found = this.#findActiveRound({ runtimeSessionId });
      if (found !== null) {
        session = found.session;
        round = found.round;
      }
    }
    if (session === null || round === null) return { ok: false, reason: 'not-found', stale: true };
    if (round.state !== 'active') {
      return {
        ok: false,
        reason: 'not-active',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (typeof runtimeSessionId === 'string' && runtimeSessionId !== ''
      && round.runtimeSessionId !== runtimeSessionId) {
      return {
        ok: false,
        reason: 'runtime-mismatch',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    if (Number.isInteger(expectedGeneration) && round.generation > expectedGeneration) {
      return {
        ok: false,
        reason: 'stale-generation',
        stale: true,
        devSessionId: session.devSessionId,
        roundId: round.roundId,
      };
    }
    round.state = 'closed';
    round.closedAt = closedAt;
    round.closeReason = reason;
    round.disconnectedAt = null;
    const operatorInput = (actor === undefined && agent === undefined && kind === undefined && clientId === undefined)
      ? null
      : { actor, agent, kind, clientId };
    if (operatorInput !== null) addOperator(round, operatorInput, 'close', closedAt);
    appendEvent(round, {
      kind: 'closed',
      at: closedAt,
      generation: round.generation,
      operator: cleanOperatorInput(operatorInput),
      detail: reason === 'closed' ? null : reason,
    });
    session.updatedAt = closedAt;
    this.#save();
    return {
      ok: true,
      devSessionId: session.devSessionId,
      roundId: round.roundId,
      round: clone(round),
    };
  }

  /* ─────────────────────────── 缺口（日志裁剪不删摘要） ─────────────────────────── */

  /** 原始归档目录被裁剪后，只在对应轮次追加 gap 标记与事件，不删除任何摘要。 */
  markArchivePruned({ projectKey = null, removed = [], dryRun = false, at = undefined } = {}) {
    if (dryRun === true || !Array.isArray(removed) || removed.length === 0) return 0;
    const markedAt = Number.isFinite(at) ? at : this.#now();
    let marked = 0;
    for (const entry of removed) {
      if (entry === null || typeof entry !== 'object' || typeof entry.directoryName !== 'string') continue;
      for (const session of this.#sessions.values()) {
        if (projectKey !== null && session.projectKey !== projectKey) continue;
        for (const round of session.rounds) {
          if (round.archive === null || round.archive.directoryName !== entry.directoryName) continue;
          if (round.gaps.some((gap) => gap.reason === 'archive-pruned'
            && gap.directoryName === entry.directoryName)) continue;
          const pruneReason = typeof entry.reason === 'string' ? entry.reason : null;
          round.gaps.push({
            at: markedAt,
            reason: 'archive-pruned',
            detail: pruneReason,
            pruneReason,
            directoryName: entry.directoryName,
          });
          appendEvent(round, {
            kind: 'gap',
            at: markedAt,
            generation: round.generation,
            detail: 'archive-pruned',
            extra: { pruneReason, directoryName: entry.directoryName },
          });
          session.updatedAt = markedAt;
          marked += 1;
        }
      }
    }
    if (marked > 0) this.#save();
    return marked;
  }

  /** 读归档失败时补记一次缺口（幂等）。 */
  markArchiveMissing({ devSessionId, roundId, reason = 'log-missing', at = undefined } = {}) {
    const session = this.#sessions.get(devSessionId);
    if (session === undefined) return false;
    const round = session.rounds.find((item) => item.roundId === roundId);
    if (round === undefined || round.archive === null) return false;
    if (round.gaps.some((gap) => gap.reason === 'archive-pruned' || gap.reason === 'archive-missing')) return false;
    const markedAt = Number.isFinite(at) ? at : this.#now();
    round.gaps.push({
      at: markedAt,
      reason: 'archive-missing',
      detail: reason,
      pruneReason: null,
      directoryName: round.archive.directoryName ?? null,
    });
    appendEvent(round, {
      kind: 'gap',
      at: markedAt,
      generation: round.generation,
      detail: 'archive-missing',
      extra: {
        pruneReason: null,
        directoryName: round.archive.directoryName ?? null,
        errorCode: reason,
      },
    });
    session.updatedAt = markedAt;
    this.#save();
    return true;
  }

  /* ─────────────────────────── 内部 ─────────────────────────── */

  #visible(session, scope) {
    if (scope === null || scope === undefined) return true;
    return entryVisible({ projectKey: session.projectKey, dshSessionId: session.lastDshSessionId ?? null }, scope);
  }

  #objectMapKey(projectKey, objectKey) {
    return `${projectKey}\u0000${objectKey}`;
  }

  #indexObject(session) {
    const key = this.#objectMapKey(session.projectKey, session.objectKey);
    let ids = this.#objects.get(key);
    if (ids === undefined) {
      ids = new Set();
      this.#objects.set(key, ids);
    }
    ids.add(session.devSessionId);
  }

  #objectSessions(projectKey, objectKey) {
    const ids = this.#objects.get(this.#objectMapKey(projectKey, objectKey));
    if (ids === undefined) return [];
    return [...ids].map((id) => this.#sessions.get(id)).filter((session) => session !== undefined);
  }

  #findDefault(projectKey, objectKey) {
    return this.#objectSessions(projectKey, objectKey).find((session) => session.isDefault === true);
  }

  #findActiveRound({ devSessionId = null, runtimeSessionId = null, projectKey = null } = {}) {
    const candidates = typeof devSessionId === 'string' && devSessionId !== ''
      ? [this.#sessions.get(devSessionId)].filter((session) => session !== undefined)
      : [...this.#sessions.values()];
    for (const session of candidates) {
      if (projectKey !== null && session.projectKey !== projectKey) continue;
      for (let index = session.rounds.length - 1; index >= 0; index -= 1) {
        const round = session.rounds[index];
        if (round.state !== 'active') continue;
        if (typeof runtimeSessionId === 'string' && runtimeSessionId !== ''
          && round.runtimeSessionId !== runtimeSessionId) continue;
        return { session, round };
      }
    }
    return null;
  }

  #createSessionRecord({
    projectKey,
    objectKey,
    topicId,
    topicName,
    isDefault,
    identityKind,
    identityTrusted,
    role,
    targetDeviceId,
    executionHostId,
    display,
    name,
    at,
  }) {
    const devSessionId = derivePersistentSessionId(projectKey, objectKey, topicId);
    const normalizedName = typeof name === 'string' && name.trim() !== ''
      ? name.trim()
      : (isDefault ? '默认会话' : (topicName ?? '未命名主题'));
    const session = {
      devSessionId,
      projectKey,
      objectKey,
      topicId,
      topicName: isDefault ? null : topicName,
      isDefault: isDefault === true,
      identityKind,
      identityTrusted: identityTrusted !== false,
      role: ROLES.includes(role) ? role : 'serial',
      targetDeviceId: targetDeviceId ?? null,
      executionHostId: executionHostId ?? null,
      name: normalizedName,
      display: display !== null && typeof display === 'object' ? { ...display } : {},
      createdAt: at,
      updatedAt: at,
      lastDshSessionId: null,
      rounds: [],
    };
    this.#sessions.set(devSessionId, session);
    this.#indexObject(session);
    return session;
  }

  #load() {
    if (!existsSync(this.#filePath)) return;
    let document;
    try {
      document = JSON.parse(readFileSync(this.#filePath, 'utf8'));
    } catch {
      // 损坏文件不覆盖读取流程：按空库启动；文件本身留待下次成功写入时原子替换。
      return;
    }
    if (document === null || typeof document !== 'object') return;
    const rawSessions = Array.isArray(document.sessions) ? document.sessions : [];
    const version = Number.isInteger(document.version) ? document.version : 1;
    let changed = version !== PERSISTENT_SESSIONS_VERSION;
    const now = this.#now();
    for (const raw of rawSessions) {
      if (raw === null || typeof raw !== 'object'
        || typeof raw.devSessionId !== 'string' || raw.devSessionId === '') {
        changed = true;
        continue;
      }
      if (this.#sessions.has(raw.devSessionId)) {
        changed = true;
        continue;
      }
      const projectKey = typeof raw.projectKey === 'string' && raw.projectKey.trim() !== ''
        ? raw.projectKey.trim()
        : null;
      if (projectKey === null) {
        changed = true;
        continue;
      }
      const objectKey = typeof raw.objectKey === 'string' && raw.objectKey !== ''
        ? raw.objectKey
        : `legacy:${raw.devSessionId}`;
      const role = ROLES.includes(raw.role) ? raw.role : 'serial';
      const hasTopicFields = typeof raw.topicId === 'string';
      let isDefault;
      let topicId;
      let topicName;
      if (typeof raw.isDefault === 'boolean') {
        isDefault = raw.isDefault;
        topicId = typeof raw.topicId === 'string' && raw.topicId !== ''
          ? raw.topicId
          : (isDefault ? 'default' : `legacy:${raw.devSessionId}`);
        topicName = isDefault ? null : (typeof raw.topicName === 'string' ? raw.topicName : (raw.name ?? null));
      } else {
        const hasDefault = this.#findDefault(projectKey, objectKey) !== undefined;
        isDefault = !hasDefault;
        topicId = isDefault ? 'default' : `legacy:${raw.devSessionId}`;
        topicName = isDefault
          ? null
          : (typeof raw.topicName === 'string' && raw.topicName !== '' ? raw.topicName : (typeof raw.name === 'string' ? raw.name : null));
      }
      if (!hasTopicFields) changed = true;
      const sessionStub = {
        devSessionId: raw.devSessionId,
        role,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : now,
      };
      const rounds = Array.isArray(raw.rounds)
        ? raw.rounds.map((round) => normalizeRound(round, { session: sessionStub, projectKey, topicId }))
        : [];
      for (let index = 0; index < rounds.length; index += 1) {
        if (!Number.isInteger(rounds[index].roundNumber) || rounds[index].roundNumber < 1) {
          rounds[index].roundNumber = index + 1;
          changed = true;
        }
      }
      const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : now;
      const session = {
        devSessionId: raw.devSessionId,
        projectKey,
        objectKey,
        topicId,
        topicName: isDefault ? null : topicName,
        isDefault,
        identityKind: typeof raw.identityKind === 'string' && raw.identityKind !== ''
          ? raw.identityKind
          : (role === 'ssh' ? 'ssh-account' : 'serial-stable'),
        identityTrusted: raw.identityTrusted !== false,
        role,
        targetDeviceId: raw.targetDeviceId ?? null,
        executionHostId: raw.executionHostId ?? null,
        name: typeof raw.name === 'string' && raw.name.trim() !== ''
          ? raw.name.trim()
          : (isDefault ? '默认会话' : (topicName ?? '未命名主题')),
        display: raw.display !== null && typeof raw.display === 'object' ? { ...raw.display } : {},
        createdAt,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt,
        lastDshSessionId: typeof raw.lastDshSessionId === 'string' ? raw.lastDshSessionId : null,
        rounds,
      };
      this.#sessions.set(session.devSessionId, session);
      this.#indexObject(session);
    }

    // Host 重启：所有未完成轮次标 interrupted（只补一次事件），历史摘要保留。
    for (const session of this.#sessions.values()) {
      for (const round of session.rounds) {
        if (round.state !== 'active') continue;
        round.state = 'interrupted';
        round.closedAt = now;
        round.closeReason = 'host-restart';
        round.disconnectedAt = null;
        appendEvent(round, {
          kind: 'interrupted',
          at: now,
          generation: round.generation,
          detail: 'host-restart',
        });
        session.updatedAt = Math.max(session.updatedAt, now);
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  #save() {
    if (this.#filePath === null) return;
    mkdirSync(dirname(this.#filePath), { recursive: true });
    const document = {
      version: PERSISTENT_SESSIONS_VERSION,
      sessions: [...this.#sessions.values()],
    };
    const text = JSON.stringify(document, null, 2);
    const temporary = `${this.#filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(temporary, text, 'utf8');
    try {
      renameSync(temporary, this.#filePath);
    } catch {
      try {
        unlinkSync(this.#filePath);
      } catch {
        // 目标本来就不存在或已被移走。
      }
      renameSync(temporary, this.#filePath);
    }
  }
}
