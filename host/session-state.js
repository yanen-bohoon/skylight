/**
 * 状态域与 generation 的唯一可执行契约（RFC §2.1–§2.3、§4.2.2 P2/G2）。
 *
 * 已删除旧路径（不叠兼容层）：旧的 5 态 + 4 presence 合并映射表及其两个导出函数都不存在了，
 * 没有任何兼容别名。
 *
 * 现在每个角色有独立状态轴：`Channel.state`、`Channel.reachability`、接口 presence
 * (`interfacePresence`) 分开取值；`DevSession.state` 只表达会话生命周期，绝不吸收
 * 设备在线/SSH 可达/烧录结果/调试 CPU 状态，也不接受 `isolated`/`error`。
 * 纯函数、零依赖，只 import L0 `devsession-contract.js`；其他模块从这里取同一份判定。
 */

import {
  CHANNEL_REACHABILITY,
  CHANNEL_ROLES,
  CHANNEL_STATES,
  DEV_SESSION_STATES,
  ENDPOINT_BINDING,
  generationVerdict,
} from './devsession-contract.js';

export {
  CHANNEL_REACHABILITY,
  CHANNEL_ROLES,
  CHANNEL_STATES,
  DEV_SESSION_STATES,
  ENDPOINT_BINDING,
  generationVerdict,
};

/** 接口 presence 轴（与 Channel.reachability / Endpoint.binding 分离）。 */
export const INTERFACE_PRESENCES = Object.freeze(['online', 'offline', 'ambiguous', 'suspended', 'unknown']);

/** 各角色的内部状态词汇；未知状态是编程错误，不静默兜底。 */
export const CHANNEL_INTERNAL_STATES = Object.freeze({
  serial: Object.freeze([
    'connecting', 'connected', 'reconnecting', 'waiting-device', 'ambiguous',
    'flashing', 'resuming', 'error', 'disconnected',
  ]),
  ssh: Object.freeze(['connecting', 'connected', 'error', 'disconnected']),
  debug: Object.freeze(['open', 'closing', 'closed', 'isolated', 'error']),
  flash: Object.freeze([
    'idle', 'planned', 'preflight', 'acquiring', 'executing', 'observing', 'releasing',
    'running', 'suspended', 'resuming', 'open', 'closing', 'closed', 'succeeded',
    'failed', 'cancelled', 'unknown', 'error',
  ]),
});

/**
 * 独立轴映射：每行是 `[Channel.state, Channel.reachability, interfacePresence]`。
 * 每个角色各一张表；不同角色的断线/挂起不会互相覆盖。
 */
const AXIS_TABLE = Object.freeze({
  serial: Object.freeze({
    connecting: ['opening', 'unknown', 'online'],
    connected: ['open', 'online', 'online'],
    reconnecting: ['open', 'offline', 'offline'],
    'waiting-device': ['open', 'offline', 'offline'],
    ambiguous: ['open', 'ambiguous', 'ambiguous'],
    flashing: ['suspended', 'unknown', 'suspended'],
    resuming: ['suspended', 'unknown', 'suspended'],
    error: ['error', 'offline', 'offline'],
    disconnected: ['closed', 'offline', 'offline'],
  }),
  ssh: Object.freeze({
    connecting: ['opening', 'unknown', 'online'],
    connected: ['open', 'online', 'online'],
    error: ['error', 'offline', 'offline'],
    disconnected: ['closed', 'offline', 'offline'],
  }),
  debug: Object.freeze({
    open: ['open', 'online', 'online'],
    closing: ['closing', 'unknown', 'unknown'],
    closed: ['closed', 'offline', 'offline'],
    // isolated 是 debug Channel 自己的终态；只停在该通道，不写进 DevSession.state。
    isolated: ['isolated', 'unknown', 'unknown'],
    error: ['error', 'offline', 'offline'],
  }),
  flash: Object.freeze({
    idle: ['opening', 'unknown', 'unknown'],
    planned: ['opening', 'unknown', 'unknown'],
    preflight: ['opening', 'unknown', 'unknown'],
    acquiring: ['opening', 'unknown', 'unknown'],
    executing: ['open', 'online', 'suspended'],
    observing: ['open', 'online', 'suspended'],
    running: ['open', 'online', 'suspended'],
    releasing: ['closing', 'online', 'suspended'],
    suspended: ['suspended', 'unknown', 'suspended'],
    resuming: ['suspended', 'unknown', 'suspended'],
    open: ['open', 'online', 'online'],
    closing: ['closing', 'unknown', 'unknown'],
    closed: ['closed', 'offline', 'offline'],
    succeeded: ['closed', 'offline', 'offline'],
    failed: ['error', 'offline', 'offline'],
    cancelled: ['closed', 'offline', 'offline'],
    unknown: ['closed', 'unknown', 'unknown'],
    error: ['error', 'offline', 'offline'],
  }),
});

const roleTableOf = (role, internal) => {
  if (!CHANNEL_ROLES.includes(role)) {
    throw new Error(`session-state: unknown channel role ${String(role)}`);
  }
  const table = AXIS_TABLE[role];
  const axis = table[internal];
  if (axis === undefined) {
    throw new Error(`session-state: unknown internal state ${role}/${String(internal)}`);
  }
  return axis;
};

/** 角色轴：返回冻结的 `{ state, reachability, interfacePresence }`（三个独立字段）。 */
export function channelAxesOf(role, internal) {
  const [state, reachability, interfacePresence] = roleTableOf(role, internal);
  return Object.freeze({ state, reachability, interfacePresence });
}

export const channelStateOf = (role, internal) => roleTableOf(role, internal)[0];
export const reachabilityOf = (role, internal) => roleTableOf(role, internal)[1];
export const interfacePresenceOf = (role, internal) => roleTableOf(role, internal)[2];

/**
 * 一条会话投影的独立轴。接受公开投影里的 `state`/`presence`（旧 UI 词汇）或显式
 * `reachability`/`interfacePresence`；只派生轴，不再合成旧 state+presence 对。
 *
 * 用途：device-service 把会话投影接入 Endpoint.binding / Channel.reachability /
 * interface presence 时，三轴各自独立。
 */
export function projectionAxesOf(session = {}) {
  const state = typeof session?.state === 'string' ? session.state : null;
  const presence = typeof session?.presence === 'string' ? session.presence : null;
  const reachability = typeof session?.reachability === 'string' && CHANNEL_REACHABILITY.includes(session.reachability)
    ? session.reachability
    : (presence === 'offline' ? 'offline'
      : presence === 'ambiguous' ? 'ambiguous'
        : presence === 'suspended' ? 'unknown'
          : state === 'error' ? 'offline'
            : state === 'closed' ? 'offline'
              : presence === 'online' && (state === 'open' || state === 'opening' || state === undefined) ? 'online'
                : 'unknown');
  const interfacePresence = typeof session?.interfacePresence === 'string'
    && INTERFACE_PRESENCES.includes(session.interfacePresence)
    ? session.interfacePresence
    : (presence !== null && INTERFACE_PRESENCES.includes(presence) ? presence : 'unknown');
  const channelState = typeof session?.channelState === 'string' && CHANNEL_STATES.includes(session.channelState)
    ? session.channelState
    : (CHANNEL_STATES.includes(state) ? state : (state === 'closed' ? 'closed' : state === 'error' ? 'error' : 'opening'));
  return Object.freeze({ state: channelState, reachability, interfacePresence });
}

/** Channel.state 的合法边表（含 suspended / isolated；closed 是终态）。 */
const CHANNEL_LEGAL_EDGES = Object.freeze({
  null: Object.freeze(['opening']),
  opening: Object.freeze(['open', 'suspended', 'isolated', 'closing', 'error']),
  open: Object.freeze(['suspended', 'isolated', 'closing', 'error']),
  suspended: Object.freeze(['open', 'isolated', 'closing', 'error']),
  isolated: Object.freeze(['closing', 'closed', 'error']),
  error: Object.freeze(['opening', 'closing']),
  closing: Object.freeze(['closed', 'open', 'suspended', 'error']),
  closed: Object.freeze([]),
});

const assertChannelState = (state, what) => {
  if (!CHANNEL_STATES.includes(state)) {
    throw new Error(`session-state: unknown ${what} channel state ${String(state)}`);
  }
};

/** Channel.state 边表（含 `null → opening`）。自环不算新迁移，保持允许。 */
export function isTransitionAllowed(from, to) {
  assertChannelState(to, 'target');
  if (from === null) return CHANNEL_LEGAL_EDGES.null.includes(to);
  assertChannelState(from, 'source');
  if (from === to) return true;
  return CHANNEL_LEGAL_EDGES[from].includes(to);
}

export const TRANSITION_CODES = Object.freeze({
  'session/validation-failed': 'session/validation-failed',
  'session/not-found': 'session/not-found',
});

/** closed 是终态：任何迟到迁移/重连/订阅都只能得到 session/not-found 语义。 */
export function checkTransition(from, to) {
  if (isTransitionAllowed(from, to)) return { ok: true };
  return { ok: false, code: from === 'closed' ? 'session/not-found' : 'session/validation-failed' };
}

export function transition(from, to) {
  const verdict = checkTransition(from, to);
  if (verdict.ok) return { ok: true, state: to };
  const error = new Error(verdict.code);
  error.code = verdict.code;
  error.from = from;
  error.to = to;
  throw error;
}

/** 关闭受理入口：open/opening/suspended/error/isolated 都能进 closing；closed 返回 null。 */
export function closingState(from) {
  if (from === 'closed') return null;
  assertChannelState(from, 'source');
  return 'closing';
}

/* ─────────────────── DevSession 生命周期（独立于 Channel/设备轴） ─────────────────── */

export function devSessionStateProblem(state) {
  if (state === 'isolated') return "DevSession.state must not be 'isolated'; isolation belongs to the debug Channel";
  if (state === 'error') return "DevSession.state must not be 'error'; channel failures stay on Channel.state";
  if (!DEV_SESSION_STATES.includes(state)) {
    return `DevSession.state must be one of ${DEV_SESSION_STATES.join('/')}`;
  }
  return null;
}

const DEV_SESSION_LEGAL_EDGES = Object.freeze({
  null: Object.freeze(['opening']),
  opening: Object.freeze(['active', 'closing', 'closed']),
  active: Object.freeze(['closing', 'closed']),
  closing: Object.freeze(['closed']),
  closed: Object.freeze([]),
});

export function isDevSessionTransitionAllowed(from, to) {
  if (devSessionStateProblem(to) !== null) return false;
  if (from === null) return DEV_SESSION_LEGAL_EDGES.null.includes(to);
  if (devSessionStateProblem(from) !== null) return false;
  if (from === to) return true;
  return DEV_SESSION_LEGAL_EDGES[from].includes(to);
}

export function checkDevSessionTransition(from, to) {
  if (isDevSessionTransitionAllowed(from, to)) return { ok: true, code: null };
  if (from === 'closed') return { ok: false, code: 'session/closed' };
  return { ok: false, code: 'session/validation-failed' };
}

/**
 * 通道状态变化是否改变 DevSession.state：默认都不改变。
 * 特别是 debug `isolated` 不得下传为 DevSession.state（RFC §2.2 / 任务 G2.1）。
 */
export function devSessionStateAfterChannel(role, channelState, currentDevSessionState) {
  if (devSessionStateProblem(currentDevSessionState) !== null) {
    return Object.freeze({ state: currentDevSessionState, changed: false, propagate: false, reason: 'invalid-dev-session-state' });
  }
  if (role === 'debug' && channelState === 'isolated') {
    return Object.freeze({
      state: currentDevSessionState,
      changed: false,
      propagate: false,
      reason: 'debug-isolated-stays-on-channel',
    });
  }
  // 任何通道失败/关闭/挂起都不能把 DevSession 置 error/closed（RFC §2.2 表）。
  return Object.freeze({ state: currentDevSessionState, changed: false, propagate: false, reason: 'channel-state-independent' });
}

/* ─────────────────────────── generation 过滤与锁内重验 ─────────────────────────── */

/**
 * 入站事件/日志/工具结果的 generation 门（RFC §2.3.2）：
 * - incoming < current：`drop`/`archive`，绝不写当前投影、时间线或状态迁移；
 * - incoming > current：`protocol-error`（不应用，按协议错误上报）；
 * - 相等：`accept`。
 */
export function eventGenerationGate(currentGeneration, incomingGeneration) {
  const verdict = generationVerdict(currentGeneration, incomingGeneration);
  if (verdict.ok) {
    return Object.freeze({
      accept: true, stale: false, protocolError: false,
      disposition: 'accept', code: null, reason: null,
    });
  }
  if (verdict.reason === 'stale-generation') {
    return Object.freeze({
      accept: false, stale: true, protocolError: false,
      disposition: 'archive', code: null, reason: 'stale-generation',
    });
  }
  if (verdict.reason === 'future-generation') {
    return Object.freeze({
      accept: false, stale: false, protocolError: true,
      disposition: 'protocol-error', code: 'session/validation-failed', reason: 'future-generation',
    });
  }
  return Object.freeze({
    accept: false, stale: false, protocolError: true,
    disposition: 'protocol-error', code: 'session/validation-failed', reason: 'invalid-generation',
  });
}

/** 旧代次（incoming < current）统一丢弃；future/invalid 仍由调用方按协议错误处理。 */
export function isStaleGeneration(currentGeneration, incomingGeneration) {
  return eventGenerationGate(currentGeneration, incomingGeneration).stale;
}

/**
 * 锁内重验（RFC §2.3.3）：从计划到执行前重验 targetDeviceId + channelId + generation
 * + 计划摘要；失配返回 `stale_session` / `device/stale` / `outcome_unknown`，一律不自动重试。
 *
 * phase 处于执行/观察/释放且已可能产生硬件副作用时，任何失配都只能落
 * `outcome_unknown`（不知道硬件是否已经动作），绝不改写成成功或重放。
 */
export function recheckOperationAtLock({ planned, current, phase = 'preflight' } = {}) {
  const executed = phase === 'executing' || phase === 'observing' || phase === 'releasing';
  const fail = (code, reason) => Object.freeze({
    ok: false,
    code: executed ? 'outcome_unknown' : code,
    reason: executed ? `post-start-${reason}` : reason,
    retryable: false,
    autoRetry: false,
    next: executed
      ? 'read evidence/device state; do not auto-replay'
      : 're-plan with the current targetDeviceId, channelId and generation',
  });
  if (planned === null || typeof planned !== 'object' || current === null || typeof current !== 'object') {
    return fail('stale_session', 'missing-binding');
  }
  if (typeof planned.targetDeviceId !== 'string' || planned.targetDeviceId === ''
    || current.targetDeviceId !== planned.targetDeviceId) {
    return fail('device/stale', 'target-mismatch');
  }
  if (typeof planned.channelId !== 'string' || planned.channelId === ''
    || current.channelId !== planned.channelId) {
    return fail('stale_session', 'channel-mismatch');
  }
  if (!Number.isInteger(planned.generation) || !Number.isInteger(current.generation)
    || planned.generation !== current.generation) {
    return fail('stale_session', 'generation-mismatch');
  }
  if (planned.planDigest !== current.planDigest) {
    return fail('stale_session', 'plan-digest-mismatch');
  }
  return Object.freeze({ ok: true, code: null, reason: null, retryable: false, autoRetry: false, next: null });
}

/**
 * 迁移/重连边界（RFC §2.1 身份合并禁令、§2.3.1）：
 * - 同一 targetDeviceId 的新 generation → 同一个 DevSession（generation 递增）；
 * - 不同 targetDeviceId → `ambiguous`，不自动合并，必须由人确认；
 * - 未确认（null）到已确认身份允许绑定；已确认身份不能自动改成别的/null。
 */
export function migrationVerdict({
  current = {},
  incomingTargetDeviceId = null,
  incomingGeneration = current?.generation,
} = {}) {
  const currentTarget = typeof current.targetDeviceId === 'string' && current.targetDeviceId !== ''
    ? current.targetDeviceId
    : null;
  const incomingTarget = typeof incomingTargetDeviceId === 'string' && incomingTargetDeviceId !== ''
    ? incomingTargetDeviceId
    : null;
  const currentGeneration = Number.isInteger(current.generation) && current.generation >= 0
    ? current.generation
    : 0;
  const validIncoming = Number.isInteger(incomingGeneration) && incomingGeneration >= 0;
  if (currentTarget !== null && incomingTarget === currentTarget) {
    if (!validIncoming) {
      return Object.freeze({
        action: 'protocol-error', merge: false, autoMerge: false,
        code: 'session/validation-failed', reason: 'invalid-generation',
      });
    }
    if (incomingGeneration < currentGeneration) {
      return Object.freeze({
        action: 'drop-stale', merge: false, autoMerge: false, code: null,
        reason: 'stale-generation', generation: current.generation,
      });
    }
    return Object.freeze({
      action: incomingGeneration > currentGeneration ? 'same-session-new-generation' : 'same-session',
      merge: true,
      autoMerge: true,
      sameDevSession: true,
      code: null,
      reason: null,
      generation: incomingGeneration,
    });
  }
  if (currentTarget === null && incomingTarget !== null) {
    if (!validIncoming) {
      return Object.freeze({
        action: 'protocol-error', merge: false, autoMerge: false,
        code: 'session/validation-failed', reason: 'invalid-generation',
      });
    }
    return Object.freeze({
      action: 'bind-confirmed-target', merge: true, autoMerge: true,
      sameDevSession: true, code: null, reason: null, generation: incomingGeneration,
    });
  }
  return Object.freeze({
    action: 'ambiguous',
    merge: false,
    autoMerge: false,
    sameDevSession: false,
    code: 'session/ambiguous',
    reason: currentTarget === null ? 'identity-unconfirmed' : 'different-target-device',
    requireHumanConfirmation: true,
    generation: Number.isInteger(incomingGeneration) ? incomingGeneration : null,
  });
}

/**
 * 取消边界（RFC §2.1 Operation / G2.4）：取消只停排队/等待或在安全点停；
 * 绝不因调用方超时释放硬件租约或中途强关。结果不可判定时落 `outcome:'unknown'`
 * 且禁止自动重放。
 */
export function cancelOperationVerdict({ phase = 'planned', cancelPolicy = 'abortable', outcomeKnown = true } = {}) {
  const terminal = phase === 'succeeded' || phase === 'failed'
    || phase === 'unknown' || phase === 'cancelled';
  if (terminal) {
    return Object.freeze({
      action: 'already-terminal',
      outcome: phase === 'unknown' ? 'unknown' : (phase === 'succeeded' ? 'succeeded' : phase),
      releaseHardwareLease: false,
      forceClose: false,
      autoReplay: false,
      reason: 'terminal',
    });
  }
  const hardwarePhase = phase === 'executing' || phase === 'observing' || phase === 'releasing';
  const waitingPhase = phase === 'planned' || phase === 'preflight' || phase === 'acquiring';
  if (waitingPhase && phase !== 'executing') {
    return Object.freeze({
      action: 'stop-waiting',
      outcome: 'cancelled',
      releaseHardwareLease: false,
      forceClose: false,
      autoReplay: false,
      reason: null,
    });
  }
  if (hardwarePhase && !outcomeKnown) {
    return Object.freeze({
      action: 'request-stop-at-safe-point',
      outcome: 'unknown',
      releaseHardwareLease: false,
      forceClose: false,
      autoReplay: false,
      reason: 'outcome-not-determinable',
    });
  }
  if (cancelPolicy === 'finish') {
    return Object.freeze({
      action: 'request-safe-stop',
      outcome: outcomeKnown ? 'cancelled' : 'unknown',
      releaseHardwareLease: false,
      forceClose: false,
      autoReplay: false,
      reason: 'finish-policy-safe-point',
    });
  }
  return Object.freeze({
    action: 'request-stop-at-safe-point',
    outcome: outcomeKnown ? 'cancelled' : 'unknown',
    releaseHardwareLease: false,
    forceClose: false,
    autoReplay: false,
    reason: hardwarePhase ? null : 'not-executing',
  });
}

/**
 * 绑定到 generation 的租约/令牌/grant（RFC §2.3.1）：重连产生新 generation 后，
 * 旧绑定立即失效，调用方必须重新获取，不能沿用旧凭据。
 */
export function boundCredentialVerdict({ boundGeneration, currentGeneration, kind = 'lease' } = {}) {
  if (!Number.isInteger(boundGeneration) || boundGeneration < 0
    || !Number.isInteger(currentGeneration) || currentGeneration < 0) {
    return Object.freeze({
      ok: false, valid: false, stale: false, invalidated: false,
      code: 'session/validation-failed', reason: 'invalid-generation', kind, retryable: false,
    });
  }
  if (boundGeneration !== currentGeneration) {
    return Object.freeze({
      ok: false, valid: false, stale: boundGeneration < currentGeneration,
      invalidated: true, code: 'session/stale',
      reason: boundGeneration < currentGeneration ? 'stale-generation' : 'generation-changed',
      kind, retryable: false,
    });
  }
  return Object.freeze({
    ok: true, valid: true, stale: false, invalidated: false,
    code: null, reason: null, kind, retryable: false,
  });
}
