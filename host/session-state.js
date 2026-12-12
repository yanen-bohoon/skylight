// 内部状态 → 公开状态的唯一映射，以及会话状态机的合法边表（契约 §3.4 / §4.2）。
// 纯函数、零依赖：主机之外的模块（事件面、动作面）都从这里取同一份判定，
// 免得第二处再拼一次状态。状态名、边、错误码与冻结文档逐字一致，改名即改契约。

export const PUBLIC_STATES = Object.freeze(['opening', 'open', 'closing', 'closed', 'error']);

export const PRESENCES = Object.freeze(['online', 'offline', 'ambiguous', 'suspended']);

// §3.4 表的 12 行内部状态；表尾「任意 / closingFor 置位」那一行不是内部状态。
export const INTERNAL_STATES = Object.freeze({
  serial: Object.freeze(['connecting', 'connected', 'reconnecting', 'waiting-device', 'ambiguous', 'flashing', 'resuming', 'error', 'disconnected']),
  ssh: Object.freeze(['connecting', 'connected', 'error', 'disconnected']),
});

const STATE_TABLE = Object.freeze({
  serial: Object.freeze({
    connecting: ['opening', 'online'],
    connected: ['open', 'online'],
    reconnecting: ['open', 'offline'],
    'waiting-device': ['open', 'offline'],
    ambiguous: ['open', 'ambiguous'],
    flashing: ['open', 'suspended'],
    resuming: ['open', 'suspended'],
    error: ['error', 'offline'],
    disconnected: ['closed', 'offline'],
  }),
  ssh: Object.freeze({
    connecting: ['opening', 'online'],
    connected: ['open', 'online'],
    error: ['error', 'offline'],
    disconnected: ['closed', 'offline'],
  }),
});

const pairFor = (sessionType, internal) => {
  const pair = STATE_TABLE[sessionType]?.[internal];
  // 未知内部状态是编程错误：静默兜底成 error/offline 会把"还活着的会话"讲成断线。
  if (!pair) throw new Error(`session-state: unknown internal state ${sessionType}/${internal}`);
  return pair;
};

export const publicStateOf = (sessionType, internal) => pairFor(sessionType, internal)[0];

export const presenceOf = (sessionType, internal) => pairFor(sessionType, internal)[1];

export const TRANSITION_CODES = Object.freeze({
  'session/validation-failed': 'session/validation-failed',
  'session/not-found': 'session/not-found',
});

// §4.2：5 状态 25 条有向边 − 自环 5 条 − 合法跨状态 10 条 = I1–I10。
// T1 的起点「（无）」不在 5 个状态里，单独记为 null。
const LEGAL_EDGES = Object.freeze({
  null: Object.freeze(['opening']),
  opening: Object.freeze(['open', 'error', 'closing']),
  open: Object.freeze(['error', 'closing']),
  error: Object.freeze(['closing', 'opening']),
  closing: Object.freeze(['closed', 'open', 'error']),
  closed: Object.freeze([]),
});

// 自环不改状态（T6/T7 只动 presence），既不是合法迁移也不在 I1–I10 里。
const assertPublicState = (state, what) => {
  if (!PUBLIC_STATES.includes(state)) throw new Error(`session-state: unknown ${what} state ${state}`);
};

export function isTransitionAllowed(from, to) {
  assertPublicState(to, 'target');
  if (from === null) return LEGAL_EDGES.null.includes(to);
  assertPublicState(from, 'source');
  if (from === to) return true;
  return LEGAL_EDGES[from].includes(to);
}

// I1–I6 是"想跳过某个必经步骤"，I7–I10 一律是终态复活，与 id 已不在注册表同义。
export function checkTransition(from, to) {
  if (isTransitionAllowed(from, to)) return { ok: true };
  return { ok: false, code: from === 'closed' ? 'session/not-found' : 'session/validation-failed' };
}

// 与 checkTransition 同一判定，失败时抛带 code 的错误，供动作层直接转成失败响应。
export function transition(from, to) {
  const verdict = checkTransition(from, to);
  if (verdict.ok) return { ok: true, state: to };
  const error = new Error(verdict.code);
  error.code = verdict.code;
  error.from = from;
  error.to = to;
  throw error;
}

// T8 的受理入口：open / error / opening 都能进 closing（T4 / T8 / T8b），closed 只能走 not-found。
export function closingState(from) {
  if (from === 'closed') return null;
  assertPublicState(from, 'source');
  return 'closing';
}
