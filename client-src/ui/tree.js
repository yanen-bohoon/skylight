// P1 会话树：模型（纯函数）+ 渲染（`renderSessionTree`）。
//
// 树只做三件事——按冻结投影分组、排序、画出来——不持有会话状态、不发动作以外的请求、
// 不新建状态层（U25 卡：状态层走 U23）。数据来源只有 §3.1 的会话投影：agent 不是实体
// （§3.3），它的 `attachedAt` 由名下最早的 `openedAt` 聚合而来。
//
// 唯一写操作是选中会话：发动作表里的激活动作（参数 `{sessionId}`，§4.4 B）。`active`/`unread`
// 归主机（§3.1）：树里只有一处在改它们——`applyTreeFrame` 照抄主机事件 E12/E13 给的值，
// 点击那一刻什么都不改。
import { UNCATEGORIZED_PROJECT_KEY } from '../../host/project-scope.js';
import { ACTION_NAMES, EVENT_NAMES, RESET_EVENT_NAME } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';
import { translateZh } from '../lib/i18n.js';
// 0040：壳 chrome / 会话树的图标统一走内联 SVG（`ui/glyphs`），不再用 ▾ ▸ ▣ ▤ ⬡ ⋯ × 字形。
import {
  ChevronGlyph,
  ChevronRightGlyph,
  CloseGlyph,
  HistoryGlyph,
  MoreGlyph,
  FolderPlusGlyph,
  PlusGlyph,
  ProjectGlyph,
  RenameGlyph,
  SearchGlyph,
  TriangleRightGlyph,
} from './glyphs.js';
import {
  canBeginRename,
  canRenameSession,
  createRenameEditor,
  isRenameKey,
  renameDisplayOf,
  renderRenameEditor,
  renderRenameHint,
  renderRenameToasts,
  selectActiveRenameInput,
} from './rename.js';
// U30：未分类行 ⋯ 菜单 + P7 清理弹层（控制器包 U31 乐观引擎，E15/回执/10s 三出口）。
import {
  createUncatPruneController,
  renderUncatMenu,
  renderUncatPruneSheet,
  renderUncatPruneToasts,
} from './uncat-prune.js';

/**
 * 选区写操作 = 会话族里的激活动作（§4.4 B）。按族内名字后缀挑，不写动作名字面量：
 * 名字只许住在 `host/protocol.js`（G4），抄一份就成第 40 个动作。
 */
export const TREE_ACTIVATE_ACTION = Object.freeze(ACTION_NAMES.SESSIONS)
  .find((name) => name.endsWith('.activate'));
/** 树要认的事件名同样只取常量表的那几个（§4.5 E7/E11/E12/E13/E14）。 */
const EVENT_CLOSED = EVENT_NAMES.find((name) => name === 'session.closed');
const EVENT_RENAMED = EVENT_NAMES.find((name) => name === 'session.renamed');
const EVENT_ACTIVE = EVENT_NAMES.find((name) => name === 'session.active');
const EVENT_UNREAD = EVENT_NAMES.find((name) => name === 'session.unread');

/** 树宽与行高（UI §4.2 / §7.4）：渲染与样式共用一份，免得两边各写一个数。 */
export const TREE_METRICS = Object.freeze({
  width: 264,
  header: 40,
  projectRow: 28,
  sessionRow: 26,
  indent: 14,
  icon: 14,
  unreadDot: 6,
});

/**
 * 壳侧栏专属的树尺寸：1:1 取自 DSH `ui-workspace/rows`（0043 验收）。
 *
 * DSH 的侧栏行是 32px 高、圆角 12、行间 2px；树只有「项目 / 会话」两级，
 * 项目行起点 9px，会话行只留 8px 行内边距（来源徽标顶到行卡左侧）。
 */
export const SHELL_TREE_METRICS = Object.freeze({
  width: 264,
  header: 36,
  projectRow: 32,
  // 两行会话行：名称行（20px）+ 参数行（18px）+ 上下内边距。
  sessionRow: 46,
  indent: 16,
  icon: 16,
  unreadDot: 6,
  projectIndent: 9,
  // 会话行缩进到项目标题下方（项目行 9 + 16 图标槽 + 6 间距），层次不再与项目行齐平。
  sessionIndent: 31,
});

/** 按绑定选一份尺寸：壳侧栏用 DSH 值，DSH 插件用原值。 */
function treeMetricsOf(handlers) {
  return handlers !== null && typeof handlers === 'object' && handlers.shellTree === true
    ? SHELL_TREE_METRICS
    : TREE_METRICS;
}

/** 展开态存在本地：键名带命名空间，别的东西写同一个 localStorage 也撞不上。 */
export const TREE_MEMORY_KEY = 'io-workbench.shell.session-tree.expanded';

/**
 * closed 是终态，不进树（§3.4 硬规则 ①）；其余状态都在树内。
 *
 * 只按**已知的关闭**判，不按"不在白名单里"判：投影里还在的会话一律进树。漏掉一条
 * 活着的会话比多显示一条不可见的更难发现（树是唯一入口），所以未知状态宁可显示。
 */
const TREE_CLOSED_STATES = new Set(['closed', 'disconnected']);

function treeStateOf(entry) {
  return textValue(entry.state);
}

function isRendered(entry) {
  return entry !== null && typeof entry === 'object' && !TREE_CLOSED_STATES.has(treeStateOf(entry));
}

/** 空 project（含纯空白、null）一律落未分类（§3.6）。 */
function projectOf(entry) {
  const project = textValue(entry.project);
  return project === '' ? UNCATEGORIZED_PROJECT_KEY : project;
}

function agentOf(entry) {
  return textValue(entry.agent);
}

function openedAtOf(entry) {
  return Number.isFinite(entry.openedAt) ? entry.openedAt : 0;
}

function byOpenedAtDesc(left, right) {
  return openedAtOf(right.session) - openedAtOf(left.session);
}

/** §4.0.2 `displayName`：主机投影里的 `name` 原样（§3.5 已裁定壳不再派生兜底名）。 */
export function treeDisplayName(entry) {
  return entry !== null && typeof entry === 'object' ? textValue(entry.name) : '';
}

/**
 * §4.0.2 `endpointLabel`：串口 `path · baudRate`，SSH `user@host:port`。只用于显示。
 */
export function endpointLabelOf(entry) {
  if (entry === null || typeof entry !== 'object') return '';
  if (entry.sessionType === 'ssh') {
    // 局部名避开 `host`：它是接缝模块（client-src/lib 下的那一份）的导出名之一，生成区借用者
    // 守卫按裸词判，会把这里记成"借了没 import"。
    const sshUser = textValue(entry.user);
    const sshHost = textValue(entry.host);
    const sshPort = Number.isInteger(entry.port) && entry.port > 0 ? entry.port : 22;
    return `${sshUser}@${sshHost}:${sshPort}`;
  }
  const target = textValue(entry.path);
  return Number.isInteger(entry.baudRate) && entry.baudRate > 0 ? `${target} · ${entry.baudRate}` : target;
}


/** §4.0.2 `nodeKey`：项目 `p:` / 会话 `s:id`。 */
export function projectNodeKey(project) {
  return `p:${project}`;
}


// ---------------------------------------------------------------------------
// 展开记忆
// ---------------------------------------------------------------------------

function readStore(store, key) {
  try {
    const raw = store !== null && store !== undefined && typeof store.getItem === 'function' ? store.getItem(key) : null;
    if (typeof raw !== 'string' || raw === '') return {};
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (value !== null && typeof value === 'object' && typeof value.expanded === 'boolean') {
        entries[name] = { expanded: value.expanded };
      }
    }
    return entries;
  } catch {
    // 本地存储坏了（被禁用 / 内容不是我们写的）：树照常渲染，只是不记得上次的展开态。
    return {};
  }
}

function writeStore(store, key, entries) {
  try {
    if (store !== null && store !== undefined && typeof store.setItem === 'function') {
      store.setItem(key, JSON.stringify(entries));
    }
  } catch {
    // 同上：写不进去等于没有记忆，不能因此抛到渲染里。
  }
}

/**
 * 展开态的记忆对象。`store` 是任何 `{getItem, setItem}`（页面里是 localStorage），
 * 测试里给一个 Map 包装即可；不给就是一份内存表。
 */
/**
 * 搜索匹配（验收：DSH 段头的「搜索会话」）：名称、端点、项目、agent 任一包含查询串即可。
 * 只筛渲染用的行，不改主机投影、不改计数来源。
 */
function sessionMatchesQuery(entry, query) {
  if (query === '') return true;
  const haystack = [treeDisplayName(entry), endpointLabelOf(entry), projectOf(entry), agentOf(entry)]
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

/** 搜索时的展开记忆：任何节点都算展开，命中的会话不会被折叠的分组藏起来。 */
const SEARCH_EXPANDED_MEMORY = Object.freeze({
  key: 'io-workbench.shell.session-tree.search',
  store: null,
  entries: new Proxy({}, { get: () => ({ expanded: true }) }),
  set() {},
});

export function treeMemoryOf(store = null, key = TREE_MEMORY_KEY) {
  const memory = { key, store, entries: readStore(store, key), set(key, value) {} };
  memory.set = (nodeKey, expanded) => {
    memory.entries = { ...memory.entries, [nodeKey]: { expanded: expanded === true } };
    writeStore(store, key, memory.entries);
  };
  return memory;
}

// ---------------------------------------------------------------------------
// 模型
// ---------------------------------------------------------------------------

function sessionRow(entry, project, t) {
  const endpointLabel = endpointLabelOf(entry);
  const displayName = treeDisplayName(entry);
  return Object.freeze({
    type: 'session',
    nodeKey: `s:${textValue(entry.id)}`,
    id: textValue(entry.id),
    project,
    agent: agentOf(entry),
    displayName,
    endpointLabel,
    // `端点（name）` 是节点文本（§3.5 末条：壳拼括号，主机只给 path/host 与 name）。
    label: t('treeSessionLabel', { endpoint: endpointLabel, name: displayName }),
    session: entry,
    state: treeStateOf(entry),
    active: entry.active === true,
    unread: entry.unread === true,
    openedBy: textValue(entry.openedBy),
    openedAt: openedAtOf(entry),
    // N3：乐观行的「打开中 · hint」与失败原因也要跟着节点走，否则渲染层读到 undefined。
    hint: textValue(entry.hint),
    reason: textValue(entry.reason),
  });
}


function projectRow(project, memory, sessions, t = translateZh) {
  const uncategorized = project === UNCATEGORIZED_PROJECT_KEY;
  const nodeKey = projectNodeKey(project);
  const remembered = memory !== null && memory.entries !== undefined ? memory.entries[nodeKey] : undefined;
  return Object.freeze({
    type: uncategorized ? 'uncategorized' : 'project',
    nodeKey,
    project,
    label: uncategorized ? t('treeUncategorized') : project,
    sessions: Object.freeze(sessions),
    count: sessions.length,
    unread: sessions.some((row) => row.unread),
    // 两级树里"选中"只属于会话行：项目行是分组头，不跟子行一起高亮（DSH 同款）；
    // 但项目行最左侧的文件夹图标会跟着「有子会话被选中」亮成 accent 蓝。
    active: false,
    childActive: sessions.some((row) => row.active === true),
    lastActivity: sessions.reduce((latest, row) => Math.max(latest, row.openedAt), 0),
    // 未分类和普通项目一样可折叠（主任裁定）：只再固定“展开”这个默认值，
    // 不再把 expandable 钉死——否则只有未分组时项目行点了没反应。
    expanded: remembered !== undefined ? remembered.expanded : (uncategorized || sessions.length > 0),
    expandable: true,
    empty: sessions.length === 0,
    emptyText: uncategorized ? t('treeEmptyUncategorized') : t('treeEmptySessions'),
  });
}

/**
 * 把一份会话投影（§3.1）编成两级树：项目 → 会话。
 *
 * @param {object[]} sessions 冻结投影；`closed` 的会被丢掉
 * @param {object} [options] `expanded` 是展开记忆（`treeMemoryOf(...)` 的返回值），
 *   `order` 是拖动排序记下的会话 id 序列；都不给时树是纯投影的函数。
 */
export function buildSessionTree(sessions, options = {}) {
  const list = Array.isArray(sessions) ? sessions.filter(isRendered) : [];
  const memory = options.expanded ?? null;
  const t = typeof options.t === 'function' ? options.t : translateZh;
  // 壳侧栏只有「项目 → 会话」两级（DSH 的工作区同构），agent 不再挂成一层；
  // `order` 是拖拽排序记下的会话 id 序列（按项目）。
  const order = options.order !== null && typeof options.order === 'object' ? options.order : null;
  const orderedSessions = (project, rows) => {
    const ids = order !== null && Array.isArray(order[project]) ? order[project] : [];
    const indexOf = id => {
      const at = ids.indexOf(id);
      // 没排过的（新建的）排在最前，和 DSH 一样新会话落在列表顶部。
      return at < 0 ? -1 : at;
    };
    return [...rows].sort((left, right) => {
      const delta = indexOf(left.id) - indexOf(right.id);
      return delta !== 0 ? delta : byOpenedAtDesc(left, right);
    });
  };

  const byProject = new Map();
  for (const entry of list) {
    const project = projectOf(entry);
    if (!byProject.has(project)) byProject.set(project, []);
    byProject.get(project).push(sessionRow(entry, project, t));
  }

  const projects = [];
  for (const [project, rows] of byProject) {
    if (project === UNCATEGORIZED_PROJECT_KEY) continue;
    projects.push(projectRow(project, memory, orderedSessions(project, rows), t));
  }
  // 项目按最近活动倒序（§1.3）。
  projects.sort((left, right) => right.lastActivity - left.lastActivity || left.project.localeCompare(right.project));

  const uncategorizedSessions = orderedSessions(
    UNCATEGORIZED_PROJECT_KEY,
    byProject.get(UNCATEGORIZED_PROJECT_KEY) ?? [],
  );
  // 未分类：固定末位、永远存在、直接挂会话（§1.3 / §1.6）。
  const uncategorizedRow = projectRow(UNCATEGORIZED_PROJECT_KEY, memory, uncategorizedSessions, t);

  const flat = [];
  for (const project of projects) {
    flat.push(project);
    if (project.expanded) flat.push(...project.sessions);
  }
  // 验收：未分组只在真的有会话时出现；模型里仍保留这一行（语义/测试读它）。
  if (uncategorizedSessions.length > 0) {
    flat.push(uncategorizedRow);
    if (uncategorizedRow.expanded) flat.push(...uncategorizedSessions);
  }

  return Object.freeze({
    projects: Object.freeze(projects),
    uncategorized: uncategorizedRow,
    // 树的可见行序：渲染与键盘导航读同一份，选中下标不会两处各算一次。
    flat: Object.freeze(flat),
    count: list.length,
    empty: list.length === 0,
    emptyTitle: t('treeEmptySessions'),
  });
}

/** 折叠：有子项才记一笔（无子项时箭头不转，见 §4.2）。 */
export function collapseTree(memory, tree, nodeKey) {
  if (!treeNodeExpandable(tree, nodeKey)) return false;
  memory.set(nodeKey, false);
  return true;
}

export function expandTree(memory, tree, nodeKey) {
  if (!treeNodeExpandable(tree, nodeKey)) return false;
  memory.set(nodeKey, true);
  return true;
}

function treeNodeExpandable(tree, nodeKey) {
  const node = tree.flat.find((item) => item.nodeKey === nodeKey);
  return node !== undefined && node.expandable === true;
}

/** 树里所有会话行的 id，按可见顺序（键盘导航的候选集）。 */
export function treeSessionOrder(tree) {
  return tree.flat.filter((node) => node.type === 'session').map((node) => node.id);
}

/** 方向键的落点：只算 id，选中本身仍走 `activateTreeSession`（UI §4.2 选中会话）。 */
export function nextTreeSelection(order, currentId, delta) {
  const list = Array.isArray(order) ? order : [];
  if (list.length === 0) return null;
  const index = list.indexOf(currentId);
  if (index < 0) return delta < 0 ? list[list.length - 1] : list[0];
  const next = Math.min(list.length - 1, Math.max(0, index + (delta < 0 ? -1 : 1)));
  return list[next];
}

/**
 * 选中会话：唯一的写操作，且只写主机（§3.1）。
 *
 * 参数名按冻结契约 §4.4 B 写死为 `{sessionId: string|null}`，与主机解参一字不差；
 * 动作名仍从 `host/protocol.js` 的族表里取，不写字面量。
 *
 * 选中即已读：只发动作，`unread` 清零由主机的 E12/E13 回来（§3.1）。
 */
export async function activateTreeSession(connection, sessionId) {
  const id = textValue(sessionId);
  if (id === '') return { ok: false, error: { code: 'tree/selection-required' } };
  if (connection === null || typeof connection !== 'object' || typeof connection.rpc !== 'function') {
    throw new TypeError('activateTreeSession needs the renderer-to-host connection seam');
  }
  return connection.rpc(TREE_ACTIVATE_ACTION, { sessionId: id });
}

// ---------------------------------------------------------------------------
// 挂载：读数据面、接事件、画树
// ---------------------------------------------------------------------------

/** 主机给的会话投影是快照；重置与单条事件都按 id 覆盖（§4.5 规则 5：幂等 upsert）。 */
function mergeSessionProjection(sessions, incoming) {
  const list = Array.isArray(sessions) ? [...sessions] : [];
  if (incoming === null || typeof incoming !== 'object' || typeof incoming.id !== 'string') return list;
  const index = list.findIndex((entry) => entry !== null && typeof entry === 'object' && entry.id === incoming.id);
  if (index < 0) list.push(incoming);
  else list[index] = { ...list[index], ...incoming };
  return list;
}

/** 事件帧 → 会话投影（§4.5：与会话有关的事件都带整条投影，少数只带 id）。 */
function sessionFromFrame(frame) {
  const data = frame !== null && typeof frame === 'object' ? frame.data : null;
  if (data === null || typeof data !== 'object') return null;
  if (data.session !== null && typeof data.session === 'object') return data.session;
  return typeof data.id === 'string' ? { id: data.id } : null;
}

/** E14 首帧：整体替换树（§4.5 规则 2）。 */
function sessionsFromReset(frame) {
  const data = frame !== null && typeof frame === 'object' ? frame.data : null;
  return data !== null && typeof data === 'object' && Array.isArray(data.sessions) ? data.sessions : [];
}

/** 按 id 改一条会话的个别字段；id 不在树里就原样返回（事件不许凭空造会话）。 */
function patchSession(list, id, patch) {
  if (typeof id !== 'string' || id === '') return list;
  return list.map((entry) => (entry !== null && typeof entry === 'object' && entry.id === id
    ? { ...entry, ...patch }
    : entry));
}

/**
 * 一帧事件 → 新会话列表（纯函数，不碰 React）。
 *
 * 帧的语义只按 §4.5 的 E12/E13/E14 与 E7/E9 来：与会话有关的帧都幂等 upsert 整条投影，
 * 而 E7 `session.closed`、E12 `session.active`、E13 `session.unread` 允许只带 id。尤其 E13
 * `{id, unread}` 只带 id——必须专门按 id 改 `unread`，否则它会被当成"无关帧"丢掉，
 * 未读点就只能等下一次带整条投影的事件才亮（评审 N1）。
 *
 * 首帧必须先是 `sessions.reset`：不是它就不拿别的帧当基线（§4.5 规则 2）。
 * 返回同一份列表表示这一帧不改树（调用方可以据此跳过重画）。
 */
export function applyTreeFrame(sessions, frame) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return list;
  const data = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
  if (frame.type === RESET_EVENT_NAME) return sessionsFromReset(frame);
  if (frame.type === EVENT_CLOSED) {
    return list.filter((entry) => entry !== null && typeof entry === 'object' && entry.id !== data.id);
  }
  if (frame.type === EVENT_ACTIVE) {
    // E12 `{activeSessionId, unreadCleared}`：选中指针与清零都由主机给（§4.0.1：active 归主机）。
    const cleared = new Set(Array.isArray(data.unreadCleared) ? data.unreadCleared : []);
    return list.map((entry) => {
      if (entry === null || typeof entry !== 'object') return entry;
      const next = { ...entry, active: entry.id === data.activeSessionId };
      if (cleared.has(entry.id)) next.unread = false;
      return next;
    });
  }
  if (frame.type === EVENT_UNREAD) {
    // E13 `{id, unread}`：只带 id 的一帧也要落到对应会话上；没有布尔值就不猜。
    if (typeof data.unread !== 'boolean') return list;
    return patchSession(list, data.id, { unread: data.unread });
  }
  if (frame.type === EVENT_RENAMED) {
    // E11 `{id, name, session}`：带整条投影就 upsert，只带 id+name 就按 id 改名字
    // ——别的窗口改名的同步全靠这一帧，丢了它就只剩本窗口的本地 pending（§4.5 E11）。
    const session = sessionFromFrame(frame);
    if (session !== null && session !== undefined && typeof session.name === 'string') {
      return mergeSessionProjection(list, session);
    }
    if (typeof data.name !== 'string') return list;
    return patchSession(list, data.id, { name: data.name });
  }
  const session = sessionFromFrame(frame);
  if (session === null) return list;
  return mergeSessionProjection(list, session);
}

/**
 * N3（U26 L2）：把新建弹层的乐观行并进树投影（UI §9.1「先画后确认」）。
 *
 * 只并 `opening` / `error`：`open` 表示回执已到，真行由事件面投影接管，再画一条就是
 * 重复行。同 project+agent+name 的真行已经出现时也跳过（ack 比事件先到时的一帧窗口）。
 * id 用 opId：真行是主机分配的 id，两者不会互相覆盖。
 */
function mergeOptimisticRows(sessions, optimistic) {
  const list = Array.isArray(sessions) ? sessions : [];
  const rows = Array.isArray(optimistic) ? optimistic : [];
  if (rows.length === 0) return list;
  const realKeys = new Set(list.map((entry) => (
    `${projectOf(entry)}\u0000${agentOf(entry)}\u0000${treeDisplayName(entry)}`
  )));
  const extra = [];
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || row.state === 'open') continue;
    const key = `${projectOf(row)}\u0000${agentOf(row)}\u0000${treeDisplayName(row)}`;
    if (realKeys.has(key)) continue;
    extra.push({
      id: textValue(row.opId),
      name: treeDisplayName(row),
      project: projectOf(row),
      agent: agentOf(row),
      state: row.state === 'error' ? 'error' : 'opening',
      openedBy: textValue(row.openedBy) === 'ai' ? 'ai' : 'human',
      sessionType: row.sessionType === 'ssh' ? 'ssh' : 'serial',
      path: textValue(row.path),
      baudRate: Number.isInteger(row.baudRate) ? row.baudRate : 0,
      host: textValue(row.host),
      port: Number.isInteger(row.port) ? row.port : 22,
      user: textValue(row.user),
      // 刚发起的行排在同项目最前；真实排序只认主机给的 openedAt。
      openedAt: Number.MAX_SAFE_INTEGER - extra.length,
      active: false,
      unread: false,
      failed: row.failed === true,
      hint: textValue(row.hint),
      reason: textValue(row.reason),
    });
  }
  return extra.length === 0 ? list : [...list, ...extra];
}

/** 展开记忆的落点：页面上是 localStorage；没有它（单测里 import 本模块）就退成内存表。 */
function localStorageOf() {
  return typeof localStorage === 'undefined' ? null : localStorage;
}

/** 验收（拖动排序）：项目 → 会话的人工行序。按项目名分桶，DSH 的拖拽顺序就是这么落的。 */
const TREE_ORDER_KEY = 'io-workbench.shell.tree-order';

function readTreeOrder(storage) {
  if (storage === null || typeof storage.getItem !== 'function') return {};
  try {
    const raw = storage.getItem(TREE_ORDER_KEY);
    if (typeof raw !== 'string' || raw === '') return {};
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const order = {};
    for (const project of Object.keys(parsed)) {
      if (Array.isArray(parsed[project])) order[project] = parsed[project].filter((id) => typeof id === 'string');
    }
    return order;
  } catch {
    return {};
  }
}

function writeTreeOrder(storage, order) {
  if (storage === null || typeof storage.setItem !== 'function') return;
  try {
    storage.setItem(TREE_ORDER_KEY, JSON.stringify(order));
  } catch {
    // 写不进去就只用这一次的内存序，下一次开窗回到默认排序。
  }
}

/** 与 `buildSessionTree` 的 orderedSessions 同一个判据：未固定（新会话）排前，其余按人工序。 */
function orderedSessionIds(entries, pinned) {
  return [...entries].sort((left, right) => {
    const leftAt = pinned.indexOf(left.id);
    const rightAt = pinned.indexOf(right.id);
    const delta = (leftAt < 0 ? -1 : leftAt) - (rightAt < 0 ? -1 : rightAt);
    return delta !== 0 ? delta : byOpenedAtDesc(left, right);
  }).map((entry) => entry.id);
}

/**
 * P1 会话树组件工厂（壳用）。
 *
 * 数据只从 `connectionSeam`（接缝模块 `client-src/lib` 下那一份）来：`events()` 首帧
 * `sessions.reset` 整体替换，之后按 id 覆盖，E12/E13 的 active/unread 就落在主机给的
 * 那份投影上——壳不自己维护未读。树只画「项目 → 会话」两级，agent 名只落在来源徽标上。
 *
 * U27：行内改名（P4）只用一个极小的本地 pending 编辑器（`createRenameEditor`），与接缝
 * 同一个 `connectionSeam`；它自己按 3s/回执/E11 三个出口结算，不再加第二套状态层。
 *
 * 钩子由装配处给：`React`（壳里是 `lib/ui-runtime` 那一份）与 `render`（React.createElement）。
 * 用注入而不是 import，是因为本模块必须能在 `client.js` 之外单独 import（client-src 隔离守卫），
 * 而 `lib/ui-runtime` 是唯一的加载器边界（它会 `require('react')`）。
 *
 * `rename` 选项（测试注入）：给了就用它当编辑器，不再按接缝新建——测试要假时钟推进 3s 超时。
 *
 * U33：`shellWiring`（`ui/shell-wiring` 的总装）在场时树共享它的 /events 连接，不再自开；
 * 没有时退回独立路径（自开一条，断线不重连——重连归总装）。
 */
export function createSessionTreeView({ React, render, rename = null, uncatPrune = null }) {
  const useEffect = typeof React.useEffect === 'function' ? React.useEffect : () => {};
  const useState = typeof React.useState === 'function' ? React.useState : (initial) => [
    typeof initial === 'function' ? initial() : initial,
    () => {},
  ];
  // 浮窗高度量完要在绘制前摆好位置（真实 React 有 useLayoutEffect；单测假 React 退回 useEffect）。
  const useIsoLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : useEffect;

  return function ShellSessionTree(props) {
    // 属性名不叫 `seam`：`client.js` 手写半在加载器外壳里有一个同名局部量，生成区借用者守卫
    // 按名字判（`x.seam` 也会命中），所以两边都用 `connectionSeam` 这个不与手写半重名的键。
    const treeSeam = props !== null && typeof props === 'object' ? props.connectionSeam : null;
    // U38：壳槽注入的翻译函数（语言由壳加载器按 navigator.language 绑定）；没有时用 zh。
    const t = props !== null && typeof props === 'object' && typeof props.t === 'function' ? props.t : translateZh;
    // U33：壳级事件面总装（`ui/shell-wiring` 那一份）。给了它，树就不再自己开 /events，
    // 只挂总装递进来的同一条连接——断线重连、崩溃横幅、[重试] 都归总装。
    const shellWiring = props !== null && typeof props === 'object' ? props.shellWiring : null;
    // U33 B3：画面相位由总装的 `shellViewOf` 递进来（树不自己判状态组合）。
    const readOnly = props !== null && typeof props === 'object' && props.readOnly === true;
    const skeleton = props !== null && typeof props === 'object' && props.skeleton === true;
    // N3（U26 L2）：新建弹层提交后先落一条乐观 opening 行——必须在树里看得见（§9.1 先画后确认）。
    const optimistic = props !== null && typeof props === 'object' && Array.isArray(props.optimistic)
      ? props.optimistic
      : [];
    const [sessions, setSessions] = useState(() => []);
    const [memory] = useState(() => treeMemoryOf(localStorageOf()));
    // 展开记忆不进 React 状态（它住在 localStorage）；每次切换就重画一次。
    const [expansionTick, setExpansionTick] = useState(0);
    // 会话行的右键菜单（只有「重命名」）一次只开一份：记的是行 id 与右键落点（视口坐标）。
    const [sessionMenu, setSessionMenu] = useState(null);
    // 悬停详情浮窗（DSH HoverCard）：800ms 停留才出现，移入浮窗不关，离开 200ms 宽限后关。
    // 计时器与 DOM 引用住在稳定的 holder 里（它们不进渲染，只供事件/副作用读写）。
    const hoverRender = props !== null && typeof props === 'object' && typeof props.renderSessionHover === 'function'
      ? props.renderSessionHover
      : null;
    const [hoverCard, setHoverCard] = useState(null);
    const [hoverHolder] = useState(() => ({
      open: false,
      sessionId: null,
      openTimer: null,
      closeTimer: null,
      rowEl: null,
      cardEl: null,
      rect: null,
      height: 0,
    }));
    const [menuHolder] = useState(() => ({ el: null }));
    const [renameEditor] = useState(() => (
      rename ?? (treeSeam !== null && typeof treeSeam === 'object' && typeof treeSeam.rpc === 'function'
        ? createRenameEditor(treeSeam, { t })
        : null)
    ));
    // U30：未分类清理控制器同样可注入（测试走假乐观引擎），生产里按接缝新建。
    // owner 裁定（U30 N1）：清空成功（回执或 E15 先到，含部分失败）由 `onPruned` 通知
    // 装配处刷新归档索引。控制器只在挂载时建一次而 props 每帧都换——用一只稳定的夹子
    // （useState 建一次的普通对象）让回调永远读最新的 props。
    const [latestProps] = useState(() => ({ current: props }));
    latestProps.current = props;
    const [uncatController] = useState(() => (
      uncatPrune ?? (treeSeam !== null && typeof treeSeam === 'object' && typeof treeSeam.rpc === 'function'
        ? createUncatPruneController(treeSeam, {
          t,
          onPruned: () => {
            const handler = latestProps.current !== null && typeof latestProps.current === 'object'
              && typeof latestProps.current.onUncatPruned === 'function' ? latestProps.current.onUncatPruned : null;
            if (handler !== null) handler();
          },
          // owner 裁定（U30 N1）：清理开始/失败超时由装配处同步乐观面（弹层统计归零已在
          // 控制器里；归档列表的本地清空/恢复在这里递给模型层）。
          onPruneStart: () => {
            const handler = latestProps.current !== null && typeof latestProps.current === 'object'
              && typeof latestProps.current.onUncatPruneStart === 'function' ? latestProps.current.onUncatPruneStart : null;
            if (handler !== null) handler();
          },
          onPruneRestore: () => {
            const handler = latestProps.current !== null && typeof latestProps.current === 'object'
              && typeof latestProps.current.onUncatPruneRestore === 'function' ? latestProps.current.onUncatPruneRestore : null;
            if (handler !== null) handler();
          },
        })
        : null)
    ));

    // 悬停浮窗的开关与计时（DSH HoverCard：800ms 停留 / 分组热态直接切换 / 200ms 关闭宽限）。
    const clearHoverTimers = () => {
      if (hoverHolder.openTimer !== null) {
        clearTimeout(hoverHolder.openTimer);
        hoverHolder.openTimer = null;
      }
      if (hoverHolder.closeTimer !== null) {
        clearTimeout(hoverHolder.closeTimer);
        hoverHolder.closeTimer = null;
      }
    };
    const resetHover = () => {
      clearHoverTimers();
      hoverHolder.open = false;
      hoverHolder.sessionId = null;
      hoverHolder.rowEl = null;
      hoverHolder.rect = null;
      hoverHolder.height = 0;
    };
    const closeHoverNow = () => {
      const active = hoverHolder.open || hoverHolder.openTimer !== null
        || hoverHolder.closeTimer !== null || hoverHolder.sessionId !== null;
      resetHover();
      if (active) setHoverCard(null);
    };
    const cancelHoverClose = () => {
      if (hoverHolder.closeTimer !== null) {
        clearTimeout(hoverHolder.closeTimer);
        hoverHolder.closeTimer = null;
      }
    };
    const armHoverClose = () => {
      if (!hoverHolder.open) return;
      cancelHoverClose();
      hoverHolder.closeTimer = setTimeout(() => {
        hoverHolder.closeTimer = null;
        resetHover();
        setHoverCard(null);
      }, HOVER_CLOSE_GRACE_MS);
    };
    const showHoverFor = (sessionId, rect, rowEl) => {
      hoverHolder.open = true;
      hoverHolder.sessionId = sessionId;
      hoverHolder.rowEl = rowEl;
      hoverHolder.rect = rect;
      setHoverCard({ sessionId, rect });
    };
    const rowRectOf = (event) => {
      const target = event !== null && typeof event === 'object' ? event.currentTarget : null;
      if (target === null || target === undefined || typeof target.getBoundingClientRect !== 'function') return null;
      const rect = target.getBoundingClientRect();
      if (rect === null || typeof rect !== 'object') return null;
      if (![rect.left, rect.top, rect.right, rect.bottom].every((value) => Number.isFinite(value))) return null;
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    };
    const onSessionHoverEnter = (node, event) => {
      if (hoverRender === null || readOnly || skeleton) return;
      if (node === null || typeof node !== 'object') return;
      if (sessionMenu !== null || draggingId !== null) return;
      if (renameEditor !== null && renameEditor.getSnapshot().editing !== null) return;
      const pointerType = event !== null && typeof event === 'object' ? event.pointerType : '';
      if (pointerType === 'touch') return;
      if (pointerType === 'mouse' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        try {
          if (window.matchMedia('(any-hover: hover)').matches === false) return;
        } catch {
          // 老 WebView 没有 matchMedia 就当桌面指针处理。
        }
      }
      const rect = rowRectOf(event);
      if (rect === null) return;
      cancelHoverClose();
      if (hoverHolder.open) {
        // DSH HoverCardGroup：浮窗已开着时移到另一行立刻换内容，不重新计时。
        if (hoverHolder.sessionId !== node.id) showHoverFor(node.id, rect, event.currentTarget);
        else {
          hoverHolder.rect = rect;
          hoverHolder.rowEl = event.currentTarget;
        }
        return;
      }
      if (hoverHolder.openTimer !== null) clearTimeout(hoverHolder.openTimer);
      const rowEl = event.currentTarget;
      hoverHolder.openTimer = setTimeout(() => {
        hoverHolder.openTimer = null;
        showHoverFor(node.id, rect, rowEl);
      }, HOVER_OPEN_DELAY_MS);
    };
    const onSessionHoverLeave = (node) => {
      if (hoverHolder.openTimer !== null) {
        clearTimeout(hoverHolder.openTimer);
        hoverHolder.openTimer = null;
      }
      if (!hoverHolder.open) return;
      const id = node !== null && typeof node === 'object' ? node.id : null;
      if (hoverHolder.sessionId === id) armHoverClose();
    };
    const onSessionMenu = (sessionId, point = null) => {
      closeHoverNow();
      const x = point !== null && typeof point === 'object' && Number.isFinite(point.x) ? point.x : 24;
      const y = point !== null && typeof point === 'object' && Number.isFinite(point.y) ? point.y : 120;
      setSessionMenu((current) => (
        current !== null && current.sessionId === sessionId ? null : { sessionId, x, y }
      ));
    };

    // 一条事件连接上的树侧监听（U33 抽出来的公共半）：挂在谁开的连接上都一样，
    // 收尾只摘自己的监听器——连接的开关归开它的一方（总装或下面的独立路径）。
    const attachEvents = (connection) => {
      const socket = connection !== null && typeof connection === 'object' ? connection.socket : null;
      if (socket === null || typeof socket.addEventListener !== 'function') return () => {};
      let first = true;
      const onFrame = (raw) => {
        let frame = raw !== null && typeof raw === 'object' ? raw.data ?? raw : null;
        if (typeof frame === 'string') {
          try {
            frame = JSON.parse(frame);
          } catch {
            return;
          }
        }
        if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return;
        // 首帧必须是 reset（§4.5 规则 2）：不是它说明对面不是事件面，接缝已经关掉这条连接，
        // 这里不拿别的帧当基线。
        if (first && frame.type !== RESET_EVENT_NAME) {
          first = false;
          return;
        }
        if (first) first = false;
        // U27：E11 先到也算对账成功（§4.5 E11「去 pending 虚线」），与回执同一出口。
        if (frame.type === EVENT_RENAMED && renameEditor !== null) {
          const renamed = frame.data !== null && typeof frame.data === 'object' ? frame.data : {};
          // 编辑器快照变了树必须重画一次：它不住在 React 状态里（那是 U31 的事）。
          if (renameEditor.event(renamed.id, renamed.name) !== null) setExpansionTick((value) => value + 1);
        }
        // U30：E15 `logs.pruned` 结算清空 pending（§4.4 E15 与回执同出口，先到先赢）。
        if (uncatController !== null && uncatController.event(frame)) setExpansionTick((value) => value + 1);
        // 帧语义全在 applyTreeFrame 里（E13 只带 id 也必须落点），这里只让 React 换一份状态。
        setSessions((list) => applyTreeFrame(list, frame));
      };
      socket.addEventListener('message', onFrame);
      return () => {
        if (typeof socket.removeEventListener === 'function') socket.removeEventListener('message', onFrame);
      };
    };

    useEffect(() => {
      // U33：总装在场就共享它的连接（连重开它都会重新递进来，基线帧也一并补上），
      // 树不自己开 /events，也不关总装的连接。
      if (shellWiring !== null && typeof shellWiring === 'object' && typeof shellWiring.onConnection === 'function') {
        let detach = () => {};
        const unsubscribe = shellWiring.onConnection((connection, baseline) => {
          detach();
          detach = attachEvents(connection);
          if (baseline !== null && baseline !== undefined) {
            setSessions((list) => applyTreeFrame(list, baseline));
          }
        });
        return () => {
          unsubscribe();
          detach();
        };
      }
      if (treeSeam === null || typeof treeSeam !== 'object' || typeof treeSeam.events !== 'function') return undefined;
      // 独立路径（无总装）：不传 since，接缝自己的游标从 0 起步、断线续接（§4.5 规则 3）。
      const connection = treeSeam.events({ query: { client: 'shell' } });
      const detach = attachEvents(connection);
      return () => {
        detach();
        if (typeof connection.close === 'function') connection.close();
        const socket = connection !== null && typeof connection === 'object' ? connection.socket : null;
        if (socket !== null && typeof socket.close === 'function') socket.close();
      };
    }, [treeSeam, shellWiring]);

    // U30：清空的异步出口（回执、E15、10s 信号）同样走订阅换重画。
    useEffect(() => {
      if (uncatController === null) return undefined;
      return uncatController.subscribe(() => setExpansionTick((value) => value + 1));
    }, [uncatController]);

    const onSelect = (sessionId) => {
      closeHoverNow();
      // 选中即已读：只发动作，清零由主机的 E12/E13 回来（§3.1）。
      void activateTreeSession(treeSeam, sessionId);
      // U36 B9：壳里会话页要跟着树的选中切 pane（写主机仍是上面那一条 `sessions.activate`；
      // 这里只是本地让日志模型把「当前会话」落到同一行，插件模式不传这个回调，行为不变）。
      if (typeof props.onActivate === 'function') {
        // 第二参数是树这一侧的投影：模型还没收到这条会话时，槽里用它补一次 attach。
        const entry = sessions.find((item) => item !== null && typeof item === 'object' && item.id === sessionId) ?? null;
        props.onActivate(sessionId, entry);
      }
    };
    const onToggle = (nodeKey) => {
      const tree = buildSessionTree(sessions, { expanded: memory });
      if (tree.flat.find((node) => node.nodeKey === nodeKey)?.expanded === true) collapseTree(memory, tree, nodeKey);
      else expandTree(memory, tree, nodeKey);
      setExpansionTick((value) => value + 1);
    };
    // 树头 [+ 新建] 与空态「新建会话」：没有更具体的起点，弹层自己取当前选区。
    const onNewSession = () => {
      if (typeof props.onNewSession === 'function') props.onNewSession(sessions.slice());
    };
    const activeId = sessions.find((entry) => entry !== null && typeof entry === 'object' && entry.active === true)?.id ?? null;
    // N3：乐观行（opening/error）并进树；真行一到（同 project+agent+name）就由它接管。
    const displaySessions = mergeOptimisticRows(sessions, optimistic);
    // 验收（DSH 段头）：搜索会话——输入框开着且非空时，树只画命中的行。
    const [treeSearchOpen, setTreeSearchOpen] = useState(false);
    const [treeQuery, setTreeQuery] = useState('');
    const treeQueryText = treeQuery.trim().toLowerCase();
    const treeSearching = treeSearchOpen && treeQueryText !== '';
    const shownSessions = treeSearching
      ? displaySessions.filter((entry) => sessionMatchesQuery(entry, treeQueryText))
      : displaySessions;
    // 验收（拖动排序）：人工行序按项目存本地。
    const [treeOrder, setTreeOrder] = useState(() => readTreeOrder(localStorageOf()));
    const [draggingId, setDraggingId] = useState(null);
    const [dragOverId, setDragOverId] = useState(null);
    const reorderWithin = (draggedId, targetId) => {
      const dragged = displaySessions.find((entry) => entry !== null && typeof entry === 'object' && entry.id === draggedId) ?? null;
      const target = displaySessions.find((entry) => entry !== null && typeof entry === 'object' && entry.id === targetId) ?? null;
      if (dragged === null || target === null) return;
      const project = projectOf(dragged);
      // 只在同一项目内排序：跨项目拖动没有语义（项目行自己按最近活动排）。
      if (projectOf(target) !== project) return;
      const current = orderedSessionIds(
        displaySessions.filter((entry) => projectOf(entry) === project),
        Array.isArray(treeOrder[project]) ? treeOrder[project] : [],
      ).filter((id) => id !== draggedId);
      const at = current.indexOf(targetId);
      current.splice(at < 0 ? current.length : at, 0, draggedId);
      const next = { ...treeOrder, [project]: current };
      setTreeOrder(next);
      writeTreeOrder(localStorageOf(), next);
      setExpansionTick((value) => value + 1);
    };
    // 拖动只在壳的两级树、未搜索、未只读时开：搜索结果是临时子集，拖动没有落点。
    const dragHandlers = !treeSearching && !readOnly
      ? {
        draggingId,
        overId: dragOverId,
        start: (sessionId, event) => {
          closeHoverNow();
          setDraggingId(sessionId);
          if (event !== null && typeof event === 'object' && event.dataTransfer !== null && typeof event.dataTransfer === 'object') {
            event.dataTransfer.effectAllowed = 'move';
            try { event.dataTransfer.setData('text/plain', sessionId); } catch { /* 老 WebView 忽略即可 */ }
          }
        },
        over: (sessionId, event) => {
          if (draggingId === null || draggingId === sessionId) return;
          if (event !== null && typeof event === 'object' && typeof event.preventDefault === 'function') event.preventDefault();
          if (event !== null && typeof event === 'object' && event.dataTransfer !== null && typeof event.dataTransfer === 'object') {
            event.dataTransfer.dropEffect = 'move';
          }
          if (dragOverId !== sessionId) setDragOverId(sessionId);
        },
        drop: (sessionId, event) => {
          if (event !== null && typeof event === 'object' && typeof event.preventDefault === 'function') event.preventDefault();
          if (draggingId !== null && draggingId !== sessionId) reorderWithin(draggingId, sessionId);
          setDraggingId(null);
          setDragOverId(null);
        },
        end: () => {
          setDraggingId(null);
          setDragOverId(null);
        },
      }
      : null;
    const renameState = renameEditor === null ? null : renameEditor.getSnapshot();
    // 编辑器出现的那一帧（`editing.key` 变化）之后把输入框全选一次（UI §4.5「输入框全选」）。
    // 放在 effect 里而不是渲染中：ref 挂上 DOM 之后才有 focus/select 可言。
    useEffect(() => {
      if (renameState?.editing === null || renameState?.editing === undefined) return undefined;
      selectActiveRenameInput();
      return undefined;
    }, [renameState === null ? '' : renameState.editing?.key ?? '']);
    // 悬停浮窗的数据：每次重画按当前树找节点；节点消失或进入只读/骨架时立刻收起。
    const tree = buildSessionTree(shownSessions, {
      expanded: treeSearching ? SEARCH_EXPANDED_MEMORY : memory,
      order: treeOrder,
      t,
    });
    const hoverNode = hoverCard === null
      ? null
      : tree.flat.find((node) => node.type === 'session' && node.id === hoverCard.sessionId) ?? null;
    useEffect(() => {
      if (hoverCard === null) return undefined;
      if (hoverNode === null || readOnly || skeleton) {
        resetHover();
        setHoverCard(null);
      }
      return undefined;
    });
    // 卸载时把悬停计时器清干净。
    useEffect(() => () => { clearHoverTimers(); }, []);
    // 右键菜单的关闭：点外面、Esc、滚动或改窗口大小（DSH Menu 不跟滚，直接收起）。
    useEffect(() => {
      if (sessionMenu === null) return undefined;
      if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
      const onPointerDown = (event) => {
        const menuEl = menuHolder.el;
        if (menuEl !== null && typeof menuEl.contains === 'function' && menuEl.contains(event.target)) return;
        setSessionMenu(null);
      };
      const onKeyDown = (event) => {
        if (event === null || typeof event !== 'object' || event.key !== 'Escape') return;
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        setSessionMenu(null);
      };
      const onViewportChange = (event) => {
        const target = event !== null && typeof event === 'object' ? event.target : null;
        if (target === menuHolder.el) return;
        if (!scrollAffects(target, menuHolder.el)) return;
        setSessionMenu(null);
      };
      const onResize = () => setSessionMenu(null);
      document.addEventListener('mousedown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('scroll', onViewportChange, true);
      window.addEventListener('resize', onResize);
      return () => {
        document.removeEventListener('mousedown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('scroll', onViewportChange, true);
        window.removeEventListener('resize', onResize);
      };
    }, [sessionMenu === null]);
    // 悬停浮窗开着时跟随滚动/改窗口大小重新贴回锚点行；浮窗自身内部滚动不算。
    useEffect(() => {
      if (hoverCard === null) return undefined;
      if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
      const update = () => {
        const rowEl = hoverHolder.rowEl;
        if (rowEl === null || rowEl === undefined || rowEl.isConnected === false
          || typeof rowEl.getBoundingClientRect !== 'function') {
          resetHover();
          setHoverCard(null);
          return;
        }
        const raw = rowEl.getBoundingClientRect();
        if (raw === null || typeof raw !== 'object'
          || ![raw.left, raw.top, raw.right, raw.bottom].every((value) => Number.isFinite(value))) {
          resetHover();
          setHoverCard(null);
          return;
        }
        const next = { left: raw.left, top: raw.top, right: raw.right, bottom: raw.bottom };
        hoverHolder.rect = next;
        setHoverCard((current) => (current === null ? null : { ...current, rect: next }));
      };
      const onScroll = (event) => {
        const target = event !== null && typeof event === 'object' ? event.target : null;
        if (target === hoverHolder.cardEl) return;
        if (!scrollAffects(target, hoverHolder.rowEl)) return;
        update();
      };
      const onResize = () => update();
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onResize);
      return () => {
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onResize);
      };
    }, [hoverCard === null]);
    // 浮窗渲染后量一次真实高度用于上下翻转/贴底；高度稳定后不再触发重画。
    useIsoLayoutEffect(() => {
      if (hoverCard === null) return;
      const cardEl = hoverHolder.cardEl;
      if (cardEl === null || cardEl === undefined) return;
      const height = cardEl.offsetHeight;
      if (!Number.isFinite(height) || height <= 0) return;
      if (Math.abs(height - hoverHolder.height) > 0.5) {
        hoverHolder.height = height;
        setExpansionTick((value) => value + 1);
      }
    });
    const treeEl = renderSessionTree(render, tree, {
      t,
      onSelect,
      onToggle,
      onNewSession,
      // 0040：壳槽把树头的三个可选项递进来；这里必须原样传下去，否则树头退回 DSH 形态。
      onHistory: props !== null && typeof props === 'object' && typeof props.onHistory === 'function'
        ? props.onHistory
        : null,
      shellTree: props !== null && typeof props === 'object' && props.shellTree === true,
      fillWidth: props !== null && typeof props === 'object' && props.fillWidth === true,
      // 验收：行序来自拖动排序。
      order: treeOrder,
      drag: dragHandlers,
      // 验收：树头三键之一——搜索会话。开着时换成一个输入框，Esc 或 × 收起。
      search: treeSearchOpen
        ? {
          value: treeQuery,
          onChange: (next) => setTreeQuery(next),
          onClose: () => { setTreeSearchOpen(false); setTreeQuery(''); },
        }
        : null,
      onSearchOpen: () => setTreeSearchOpen(true),
      hostRunning: props.hostRunning,
      // B3：loading 时画 6 行骨架；crashed/host-stopped 时整树只读。
      skeleton,
      readOnly,
      ...renameHandlers(renameEditor, () => sessions, setExpansionTick, (session) => {
        // 回执/事件带回的整条投影按 id 并进树（与会话事件同一条 upsert，§4.5 规则 5）。
        setSessions((list) => mergeSessionProjection(list, session));
      }),
      ...uncatPruneHandlers(uncatController, props, setExpansionTick),
      sessionMenuId: sessionMenu === null ? null : sessionMenu.sessionId,
      sessionMenuPoint: sessionMenu,
      onSessionMenu,
      menuRef: (el) => { menuHolder.el = el ?? null; },
      onHoverDismiss: closeHoverNow,
      onSessionHoverEnter: hoverRender === null ? null : onSessionHoverEnter,
      onSessionHoverLeave: hoverRender === null ? null : onSessionHoverLeave,
    });
    const hoverEl = hoverCard !== null && hoverNode !== null && hoverRender !== null
      ? render('div', {
        key: 'sh-hovercard',
        className: 'sh-hovercard',
        'data-sh-hovercard': hoverNode.id,
        role: 'tooltip',
        ref: (el) => { hoverHolder.cardEl = el ?? null; },
        onPointerEnter: cancelHoverClose,
        onPointerLeave: armHoverClose,
        style: (() => {
          const place = placeHoverCard(hoverCard.rect, hoverHolder.height, hoverViewport());
          return { left: `${place.left}px`, top: `${place.top}px`, maxHeight: `${place.maxHeight}px` };
        })(),
      }, hoverRender(hoverNode))
      : null;
    return render('div', { 'data-sh-tree-mount': 'true', 'data-sh-tree-expansion': String(expansionTick), 'data-sh-tree-active': activeId ?? '' },
      treeEl,
      hoverEl,
    );
  };
}

/**
 * U27 的接线：三个入口（双击 / ⋯ / F2）都落到 `begin`，回执/超时/事件由编辑器自己结算；
 * 每次结算都要让树重画一次（编辑器快照不住在 React 状态里，那是 U31 的事）。
 *
 * `land` 是"把回执/事件里的整条投影落到树上"的唯一出口（UI §9.3「回执成功 → 用回执数据
 * 落地」）：ack 的 `{session}` 与 E11 的 `session` 都走它，所以行上的名字不再依赖 E11 是否
 * 已由主机接线发出。
 */
function renameHandlers(renameEditor, sessionsOf, bump, land) {
  if (renameEditor === null) return { rename: null };
  const entryOf = (sessionId) => {
    const list = sessionsOf();
    return list.find((entry) => entry !== null && typeof entry === 'object' && entry.id === sessionId) ?? null;
  };
  // 保存中（存在 pending）与编辑中都由 `canBeginRename` 挡掉——传整份编辑器快照，
  // 不再靠调用点各传一个字段（评审 N3：过去 ⋯/F2 传 null，保存中能再开一个输入框）。
  const onRename = (sessionId, name) => {
    const entry = entryOf(sessionId);
    if (!canBeginRename(entry, renameEditor.getSnapshot())) return;
    renameEditor.begin(sessionId, name);
    bump((value) => value + 1);
  };
  // 提交是异步的（回执/超时/事件都会改那一份快照）：每个出口都要让树重画一次。
  const submit = (sessionId, draft) => {
    const entry = entryOf(sessionId);
    const done = (result) => {
      // 回执成功就把它带回的整条投影落地，再重画（顺序不能反：先改数据再画）。
      if (result !== null && typeof result === 'object' && result.ok === true && result.session !== null) {
        land(result.session);
      }
      bump((value) => value + 1);
    };
    const outcome = renameEditor.submit(entry, draft);
    bump((value) => value + 1);
    if (outcome !== null && typeof outcome?.then === 'function') void outcome.then(done, () => bump((value) => value + 1));
  };
  const rename = renameEditor.getSnapshot();
  return {
    rename,
    onRename,
    onClearFailed: (sessionId) => { renameEditor.clearFailed(sessionId); bump((n) => n + 1); },
    onDismissToast: (toastId) => { renameEditor.dismissToast(toastId); bump((n) => n + 1); },
    // 「重试」= 重新打开该行的编辑器（失败时名字已回滚，重试就是再来一次）。
    onRetryToast: (sessionId) => {
      const entry = entryOf(sessionId);
      if (!canBeginRename(entry, renameEditor.getSnapshot())) return;
      renameEditor.dismissToast(renameEditor.getSnapshot().toasts.find((item) => item.sessionId === sessionId)?.id ?? '');
      renameEditor.begin(sessionId, entry?.name ?? '');
      bump((n) => n + 1);
    },
    renameActions: {
      onInput: (value) => { renameEditor.input(value); bump((n) => n + 1); },
      onSubmit: (draft) => submit(rename.editing === null ? '' : rename.editing.sessionId, draft),
      onCancel: () => { renameEditor.cancel(); bump((n) => n + 1); },
    },
  };
}

/**
 * U30 的接线：未分类行 ⋯ 只开/关菜单与弹层，真正的 rpc（dryRun 统计、execute）都在控制器里。
 * `onOpenUncatArchive` 由外层接线（手写半把它指到归档浏览器），树自己不知道归档入口在哪。
 */
function uncatPruneHandlers(uncatController, props, bump) {
  if (uncatController === null) return { uncat: null };
  return {
    uncat: uncatController.getSnapshot(),
    // 「清空」可点与否还差一个树外事实：归档里有没有未分类归档可清（树只看得见活动会话）。
    uncatHasArchive: props !== null && typeof props === 'object' && props.uncatHasArchive === true,
    // 树里的 ⋯ 是菜单开关，不是删除入口（P7 弹层才是，UI §4.8）。
    onUncatMenu: () => { uncatController.toggleMenu(); bump((n) => n + 1); },
    onUncatCloseMenu: () => { uncatController.closeMenu(); bump((n) => n + 1); },
    onUncatPrune: () => { void uncatController.openConfirm(); bump((n) => n + 1); },
    onUncatOpenArchive: () => {
      uncatController.closeMenu();
      bump((n) => n + 1);
      if (typeof props.onOpenUncatArchive === 'function') props.onOpenUncatArchive();
    },
    onUncatCancel: () => { uncatController.close(); bump((n) => n + 1); },
    onUncatConfirm: () => { void uncatController.prune(); bump((n) => n + 1); },
    onUncatRetry: () => { void uncatController.retry(); bump((n) => n + 1); },
    onUncatDismissToast: (toastId) => { uncatController.dismissToast(toastId); bump((n) => n + 1); },
  };
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

const TREE_STYLE = Object.freeze({
  // 树的底由外层给：DSH 插件里是宿主侧栏，壳里是 `.sh-sidebar` 的 --sh-bg-sidebar。
  // 这里再铺一层 --sh-bg-1 会盖掉侧栏色（验收：深色要与 DSH 侧栏同底）。
  list: { display: 'flex', flexDirection: 'column', background: 'transparent', color: 'var(--sh-text-1)', font: 'var(--sh-font-12)' },
  // 底与悬停写在 `.sh-sidebar .sh-tree-row` 上（window.html）：行内 background 会盖住 :hover，
  // 所以这里不许再写 background。DSH 侧栏的行本来就是透明的，去掉不影响插件形态。
  row: { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 8px', cursor: 'pointer', color: 'var(--sh-text-1)', textAlign: 'left', width: '100%' },
  // 壳侧栏行首唯一的图标槽（DSH `.slot`）：16×20，箭头 / 文件夹 / 状态点都落在这一格。
  slot: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: '16px', height: '20px', color: 'var(--sh-text-3)' },
  // 显隐交给 window.html 的 .sh-tree-chevron / .sh-tree-folder 规则（悬停换图标）。
  // 这里不能再写 display：行内样式会盖过 CSS 的 display:none，两个图标会同时出现。
  slotGlyph: { alignItems: 'center', justifyContent: 'center' },
  // 验收（两级工作区）：会话行首的来源徽标——小方块，颜色按来源分档（行内给色）。
  originBadge: {
    flex: '0 0 auto',
    minWidth: '16px',
    height: '16px',
    padding: '0 5px',
    borderRadius: '5px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    fontSize: '10px',
    fontWeight: '600',
    lineHeight: '16px',
    letterSpacing: '0',
    whiteSpace: 'nowrap',
  },
  arrow: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: '12px', height: '12px', color: 'var(--sh-text-3)' },
  icon: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: '14px', height: '14px', color: 'var(--sh-text-2)' },
  // 树头图标键（历史 / 新建）：与行尾图标同一档尺寸，禁用态走灰字。
  // 壳侧栏树头图标键：DSH 段头右侧 28×28 的图标按钮（悬停底在 CSS 里，行内不写 background）。
  headButton: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto', width: '28px', height: '28px', padding: '0', border: 'none' },
  label: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  count: { color: 'var(--sh-text-3)', font: 'var(--sh-font-11)' },
  unreadDot: { width: '6px', height: '6px', borderRadius: '50%', background: 'var(--sh-accent)', flex: '0 0 auto' },
  selected: { background: 'var(--sh-bg-3)', boxShadow: 'inset 2px 0 0 var(--sh-accent)' },
  sessionDot: { width: '6px', height: '6px', borderRadius: '50%', flex: '0 0 auto' },
  // N3：乐观 opening 行的「打开中」pill（§9.1 三件套之一）。
  pill: {
    flex: '0 0 auto',
    maxWidth: '120px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    padding: '0 6px',
    borderRadius: '999px',
    background: 'var(--sh-bg-3)',
    font: 'var(--sh-font-11)',
  },
});

/**
 * 树根宽度：DSH 侧栏里保持原来的固定 264（既有行为不变）；壳侧栏里填满可用宽度，
 * 不再比侧栏内容盒宽 24px（0040：横向滚动条与「新建会」截断都来自这个固定宽）。
 */
function treeListStyle(fillWidth) {
  return fillWidth === true
    ? { ...TREE_STYLE.list, width: '100%', maxWidth: '100%', minWidth: 0 }
    : { ...TREE_STYLE.list, width: `${TREE_METRICS.width}px` };
}

/** 树头图标键：壳里的「历史」「新建会话」。`data-sh-tree-action` 是既有截图/用例的钩子。 */
function treeHeadButton(h, { key, action, label, title, enabled, onClick, children }) {
  return h('button', {
    key,
    type: 'button',
    className: `sh-tree-head-btn sh-tree-${action}`,
    'aria-label': label,
    'data-sh-tree-action': action,
    disabled: !enabled,
    style: {
      ...TREE_STYLE.headButton,
      // DSH 段头图标：常态二级色，悬停一级色（CSS 里换），禁用三级色。
      color: enabled ? 'var(--sh-text-2)' : 'var(--sh-text-3)',
      cursor: enabled ? 'pointer' : 'not-allowed',
    },
    onClick: () => { if (enabled) onClick(); },
  }, children);
}

/** 保存中的名称格：1px accent 虚线底边（UI §4.5 / §9.2「行内立即显示新名 + 1px accent 虚线底」）。 */
const RENAME_PENDING_STYLE = Object.freeze({ borderBottom: '1px dashed var(--sh-accent)' });

/** 会话行的状态点颜色（§4.2 状态）：打开中黄、关闭中灰、错误红、其余绿。 */
function sessionDotColor(state) {
  if (state === 'opening') return 'var(--sh-warn)';
  if (state === 'closing') return 'var(--sh-border-3)';
  if (state === 'error') return 'var(--sh-danger)';
  return 'var(--sh-success)';
}

/**
 * 验收：会话行的来源徽标（DSH 会话行的来源标识同职）——人工固定琥珀；agent 名按稳定
 * 哈希分到四种令牌色里，鼠标悬停的 title 写全名。
 */
const ORIGIN_TONES = Object.freeze([
  { bg: 'var(--sh-agent-soft)', fg: 'var(--sh-agent)' },
  { bg: 'var(--sh-accent-soft)', fg: 'var(--sh-accent)' },
  { bg: 'var(--sh-success-soft)', fg: 'var(--sh-success)' },
  { bg: 'var(--sh-warn-soft)', fg: 'var(--sh-warn)' },
]);

function originBadgeOf(node, t) {
  const openedBy = textValue(node.openedBy);
  const agent = textValue(node.agent);
  if (openedBy === 'human' || agent === '') {
    return {
      // 徽标内直接写完整来源名（human / ai），不再用单字母缩写。
      label: openedBy === 'human' ? 'human' : 'ai',
      title: openedBy === 'human' ? t('humanSource') : t('agentSource'),
      bg: 'var(--sh-human-soft)',
      fg: 'var(--sh-human)',
    };
  }
  let hash = 0;
  for (let index = 0; index < agent.length; index += 1) hash = (hash * 31 + agent.charCodeAt(index)) >>> 0;
  const tone = ORIGIN_TONES[hash % ORIGIN_TONES.length];
  // 徽标最多 5 个字符（主任裁定）：长名截前 5 位，全名留在 title 里。
  const label = Array.from(agent.toLowerCase()).slice(0, 5).join('');
  return { label, title: agent, bg: tone.bg, fg: tone.fg };
}

function sourceBadge(openedBy, t) {
  return openedBy === 'human' ? t('humanSource') : t('agentSource');
}

function rowButton(h, { node, className, height, indent, selected, expanded, expandable, onClick, onDoubleClick, onKeyDown, style, children, shell, extra }) {
  return h('div', {
    className,
    ...(extra ?? {}),
    // 树语义由每个节点自己的 `aria-expanded` 表达；普通行不冒充 treeitem
    // （交互语义归 P1 的键盘/无障碍卡，U25 只画行）。
    'data-sh-tree-row': node.nodeKey,
    'aria-expanded': expandable ? (expanded ? 'true' : 'false') : undefined,
    'aria-selected': selected ? 'true' : undefined,
    style: {
      ...TREE_STYLE.row,
      height: `${height}px`,
      paddingLeft: `${indent}px`,
      // 壳侧栏的选中与 DSH 同款：只换底色（走 `.sh-tree-selected` 的 CSS），没有强调竖条。
      ...(selected && shell !== true ? TREE_STYLE.selected : {}),
      ...(shell === true ? { font: 'var(--sh-font-14)' } : {}),
      ...(node.empty === true ? { color: 'var(--sh-text-3)', font: 'var(--sh-font-12)' } : {}),
      ...(style ?? {}),
    },
    tabIndex: onKeyDown === undefined ? undefined : 0,
    onClick,
    // 会话行双击给 P4 行内改名用（UI §4.2）；展开/折叠只认单击，别让双击顺带收起来。
    onDoubleClick,
    onKeyDown,
  }, ...children);
}

// DSH HoverCard / Menu 的尺寸与间距常量（对齐 DSH 源码：ANCHOR_GAP=8、VIEWPORT_MARGIN=8；
// Menu 视口边距 12、锚点间距 4）。
const HOVER_OPEN_DELAY_MS = 800;
const HOVER_CLOSE_GRACE_MS = 200;
const HOVER_CARD_WIDTH = 244;
const HOVER_CARD_GAP = 8;
const HOVER_CARD_MARGIN = 8;
const MENU_VIEWPORT_MARGIN = 12;
const MENU_ANCHOR_GAP = 4;
const MENU_ESTIMATED_WIDTH = 144;
const MENU_ESTIMATED_HEIGHT = 42;

/** 视口尺寸：Node（单测）里没有 window，给个桌面默认值。 */
function hoverViewport() {
  if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && Number.isFinite(window.innerHeight)) {
    return { width: window.innerWidth, height: window.innerHeight };
  }
  return { width: 1280, height: 800 };
}

/**
 * 这次滚动会不会带着 el 一起移动（只看文档本身和 el 的祖先滚动容器）。
 * 浮窗/菜单是 fixed 定位、靠 JS 跟随，别的面板（比如日志区自动滚动）滚起来不该收掉它们。
 */
function scrollAffects(target, el) {
  if (target === null || target === undefined) return false;
  if (typeof document !== 'undefined') {
    if (target === document || target === document.documentElement
      || (document.scrollingElement !== null && target === document.scrollingElement)) return true;
  }
  if (el === null || el === undefined) return false;
  if (target === el) return true;
  return typeof target.contains === 'function' && target.contains(el);
}

/**
 * DSH HoverCard compact 落点：优先锚点右侧、与锚点顶对齐；放不下依次翻到左侧、贴底右侧、
 * 贴底左侧、锚点下方、锚点上方，最后钉在右下角。`maxHeight` 只跟视口有关，避免量高反馈循环。
 */
function placeHoverCard(rect, height, viewport) {
  const vw = viewport.width;
  const vh = viewport.height;
  const margin = HOVER_CARD_MARGIN;
  const gap = HOVER_CARD_GAP;
  const maxHeight = Math.max(0, vh - margin * 2);
  const h = Math.min(Math.max(Number.isFinite(height) ? height : 0, 0), maxHeight);
  const left = Number.isFinite(rect?.left) ? rect.left : 0;
  const top = Number.isFinite(rect?.top) ? rect.top : 0;
  const right = Number.isFinite(rect?.right) ? rect.right : left;
  const bottom = Number.isFinite(rect?.bottom) ? rect.bottom : top;
  const clampX = (x) => Math.min(Math.max(x, margin), Math.max(margin, vw - margin - HOVER_CARD_WIDTH));
  const clampY = (y) => Math.min(Math.max(y, margin), Math.max(margin, vh - margin - h));
  const place = (x, y) => ({ left: clampX(x), top: clampY(y), maxHeight });
  const fitsRight = right + gap + HOVER_CARD_WIDTH <= vw - margin;
  const fitsLeft = left - gap - HOVER_CARD_WIDTH >= margin;
  const topAligned = top + h <= vh - margin;
  const lowTop = vh - margin - h;
  if (fitsRight && topAligned) return place(right + gap, top);
  if (fitsLeft && topAligned) return place(left - gap - HOVER_CARD_WIDTH, top);
  if (fitsRight && h <= vh - margin * 2) return place(right + gap, lowTop);
  if (fitsLeft && h <= vh - margin * 2) return place(left - gap - HOVER_CARD_WIDTH, lowTop);
  if (bottom + gap + h <= vh - margin) return place(clampX(left), bottom + gap);
  if (top - gap - h >= margin) return place(clampX(left), top - gap - h);
  return place(vw - margin - HOVER_CARD_WIDTH, vh - margin - h);
}

/** 右键落点（视口坐标）：指针坐标优先；键盘菜单键没有坐标时落在行右下方。 */
function contextMenuPoint(event) {
  if (event === null || typeof event !== 'object') return null;
  const x = event.clientX;
  const y = event.clientY;
  if (Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0)) return { x, y };
  const target = event.currentTarget;
  if (target !== null && target !== undefined && typeof target.getBoundingClientRect === 'function') {
    const rect = target.getBoundingClientRect();
    if (rect !== null && typeof rect === 'object' && Number.isFinite(rect.left) && Number.isFinite(rect.bottom)) {
      return { x: rect.left + 24, y: rect.bottom - 8 };
    }
  }
  return null;
}

/**
 * DSH Menu 落点：优先落在指针下方 4px、左缘与指针齐平；下方放不下翻到上方；
 * 都放不下贴视口顶部（窗口回退）；左右夹在 12px 视口边距内。
 */
function placeContextMenu(point, viewport, size) {
  const vw = viewport.width;
  const vh = viewport.height;
  const margin = MENU_VIEWPORT_MARGIN;
  const gap = MENU_ANCHOR_GAP;
  const width = Math.min(size.width, Math.max(0, vw - margin * 2));
  const height = Math.min(size.height, Math.max(0, vh - margin * 2));
  const rawX = point !== null && Number.isFinite(point?.x) ? point.x : margin;
  const rawY = point !== null && Number.isFinite(point?.y) ? point.y : margin;
  const left = Math.min(Math.max(rawX, margin), Math.max(margin, vw - margin - width));
  const belowTop = Math.max(margin, rawY + gap);
  if (belowTop + height <= vh - margin) {
    return { left, top: belowTop, maxHeight: Math.max(0, vh - margin - belowTop) };
  }
  const aboveTop = rawY - gap - height;
  if (aboveTop >= margin) {
    return { left, top: aboveTop, maxHeight: Math.max(0, vh - margin - aboveTop) };
  }
  return { left, top: margin, maxHeight: Math.max(0, vh - margin * 2) };
}

/**
 * 一个会话行（U25 行组件 + U27 的行内改名挂接）。
 *
 * 改名只改**节点文本那一格**：`● COM3 · 115200（` + 名称 + `）`。所以行内编辑器落在
 * 原来那一段名称格（`sh-tree-label`）的位置上，端点前缀与来源徽标都不动（UI §4.5）。
 */
function renderSessionRow(h, node, handlers) {
  const classes = ['sh-tree-row', 'sh-tree-session'];
  if (node.active) classes.push('sh-tree-selected');
  if (node.state === 'opening') classes.push('sh-tree-opening');
  if (node.state === 'closing') classes.push('sh-tree-closing');
  if (node.state === 'error') classes.push('sh-tree-error');
  // B3：crashed/host-stopped → 整树只读（灰点、菜单/关闭禁用）；行本身仍可见。
  const readOnly = handlers.readOnly === true;
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const rename = handlers.rename ?? null;
  const editing = rename !== null && rename.editing !== null && rename.editing.sessionId === node.id ? rename.editing : null;
  const pending = editing === null && rename !== null ? (rename.pending[node.id] ?? null) : null;
  const failed = rename !== null && rename.failed[node.id] !== undefined;
  // 编辑中显示原名（草稿只在输入框里）；保存中才把 pending 记录交给显示层算虚线。
  const shown = renameDisplayOf(node.session, pending === null ? null : { pending: true, name: pending.name });
  // 三个入口共用一个判据：传整份编辑器快照，保存中/编辑中一律不开（评审 N3）；只读时也不开。
  const canOpen = !readOnly && editing === null && canBeginRename(node.session, rename);
  const shell = handlers.shellTree === true;
  const metrics = treeMetricsOf(handlers);
  const dotStyle = { ...TREE_STYLE.sessionDot, background: readOnly ? 'var(--sh-border-3)' : sessionDotColor(node.state) };
  // 两级工作区：来源徽标在状态点之前；徽标颜色按 openedBy / agent 分档，title 写全名。
  const origin = shell ? originBadgeOf(node, t) : null;
  const drag = shell ? handlers.drag ?? null : null;
  if (drag !== null && drag.draggingId === node.id) classes.push('sh-tree-dragging');
  if (drag !== null && drag.overId === node.id && drag.draggingId !== node.id) classes.push('sh-tree-drop-target');
  const dragProps = drag === null ? null : {
    draggable: true,
    onDragStart: (event) => drag.start(node.id, event),
    onDragOver: (event) => drag.over(node.id, event),
    onDrop: (event) => drag.drop(node.id, event),
    onDragEnd: () => drag.end(),
  };
  // 验收：重命名改到右键会话行；行尾不再挂 ⋯ 与 ×（关闭统一走终端 tab 上的 ×）。
  const hoverEnter = typeof handlers.onSessionHoverEnter === 'function' ? handlers.onSessionHoverEnter : null;
  const hoverLeave = typeof handlers.onSessionHoverLeave === 'function' ? handlers.onSessionHoverLeave : null;
  const rowExtra = {
    ...(dragProps ?? {}),
    ...(hoverEnter === null ? {} : { onPointerEnter: (event) => hoverEnter(node, event) }),
    ...(hoverLeave === null ? {} : { onPointerLeave: () => hoverLeave(node) }),
    onContextMenu: (event) => {
      if (event !== null && typeof event === 'object' && typeof event.preventDefault === 'function') event.preventDefault();
      if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation();
      if (readOnly || !canOpen) return;
      handlers.onSessionMenu(node.id, contextMenuPoint(event));
    },
  };
  return rowButton(h, {
    node,
    className: classes.join(' '),
    height: metrics.sessionRow,
    // 验收：会话行的来源徽标顶到行卡最左侧——只留行自身的 8px 内边距；
    // 壳里整行缩进到项目标题下方，项目行与会话行不再齐平成一个块。
    indent: shell ? metrics.sessionIndent : 36,
    extra: rowExtra,
    shell,
    selected: node.active,
    expandable: false,
    // 点击行 = 选中，同时清掉改名/关闭的失败竖条（UI §9.4「保留到该行下一次被点击」）。
    onClick: () => {
      handlers.onSelect(node.id);
      if (failed) handlers.onClearFailed(node.id);
    },
    // 右键行 = 行内改名入口（菜单里只有「重命名」一项）；F2 作为键盘等价入口保留。
    onKeyDown: (event) => {
      if (!isRenameKey(event)) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (!canOpen) return;
      if (typeof handlers.onHoverDismiss === 'function') handlers.onHoverDismiss();
      handlers.onRename(node.id, shown.name);
    },
    // 改名失败的会话行留一条 danger 左竖条，直到下一次操作（UI §9.1 第 3 条）。
    style: {
      ...(failed ? { boxShadow: 'inset 2px 0 0 var(--sh-danger)' } : {}),
      // N3：乐观 opening 行 70% 不透明——还没被主机确认（§9.1 三件套）。
      ...(node.state === 'opening' ? { opacity: '0.7' } : {}),
      // 壳里会话行两行：第一行 徽标 / 状态点 / 名称，第二行 端点参数。
      ...(shell
        ? { flexDirection: 'column', alignItems: 'stretch', justifyContent: 'center', gap: '1px', paddingTop: '3px', paddingBottom: '3px' }
        : {}),
    },
    children: shell
      ? renderShellSessionLines(h, node, {
        origin,
        dotStyle,
        t,
        nameNode: editing === null
          ? renderSessionLabel(h, node, shown, t, true)
          : renderSessionNameEditing(h, editing, handlers, t),
        hintNode: editing === null ? renderRenameHint(h, null) : renderRenameHint(h, editing),
      })
      : [
        h('span', { key: 'dot', className: 'sh-tree-dot', style: dotStyle }),
        editing === null
          ? renderSessionLabel(h, node, shown, t)
          : renderSessionLabelEditing(h, node, editing, handlers, t),
        editing === null ? renderRenameHint(h, null) : renderRenameHint(h, editing),
        node.state === 'opening'
          ? h('span', {
            key: 'opening',
            className: 'sh-tree-open-pill',
            'data-sh-tree-opening': node.id,
            style: { ...TREE_STYLE.pill, color: 'var(--sh-warn)' },
          }, node.hint === '' ? t('treeOpening') : t('treeOpeningWithHint', { hint: node.hint }))
          : null,
        node.state === 'error' && node.reason !== ''
          ? h('span', {
            key: 'open-error',
            className: 'sh-tree-open-error',
            'data-sh-tree-open-error': node.id,
            style: { ...TREE_STYLE.pill, color: 'var(--sh-danger)' },
          }, node.reason)
          : null,
        h('span', { key: 'source', className: 'sh-tree-badge', 'data-sh-tree-source': node.openedBy }, sourceBadge(node.openedBy, t)),
        node.unread ? h('span', { key: 'unread', className: 'sh-tree-unread', 'data-sh-tree-unread': node.id, style: TREE_STYLE.unreadDot }) : null,
      ],
  });
}

/**
 * 壳侧栏的两行会话行：第一行是徽标 / 状态点 / 会话名，第二行只放剩余参数
 * （串口 `path · baud`，SSH `user@host:port`）。名称独占一行后才不会被端点前缀挤掉。
 */
function renderShellSessionLines(h, node, { origin, dotStyle, t, nameNode, hintNode }) {
  const opening = node.state === 'opening'
    ? h('span', {
      key: 'opening',
      className: 'sh-tree-open-pill',
      'data-sh-tree-opening': node.id,
      style: { ...TREE_STYLE.pill, color: 'var(--sh-warn)' },
    }, node.hint === '' ? t('treeOpening') : t('treeOpeningWithHint', { hint: node.hint }))
    : null;
  const error = node.state === 'error' && node.reason !== ''
    ? h('span', {
      key: 'open-error',
      className: 'sh-tree-open-error',
      'data-sh-tree-open-error': node.id,
      style: { ...TREE_STYLE.pill, color: 'var(--sh-danger)' },
    }, node.reason)
    : null;
  return [
    h('div', {
      key: 'top',
      className: 'sh-tree-session-top',
      style: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, width: '100%' },
    },
      h('span', {
        key: 'origin',
        className: 'sh-tree-origin',
        'data-sh-tree-origin': node.agent !== '' ? node.agent : node.openedBy,
        title: origin.title,
        style: { ...TREE_STYLE.originBadge, background: origin.bg, color: origin.fg },
      }, origin.label),
      h('span', { key: 'slot', className: 'sh-tree-slot', style: TREE_STYLE.slot }, h('span', { key: 'dot', className: 'sh-tree-dot', style: dotStyle })),
      nameNode,
      hintNode,
      opening,
      error,
      node.unread ? h('span', { key: 'unread', className: 'sh-tree-unread', 'data-sh-tree-unread': node.id, style: TREE_STYLE.unreadDot }) : null,
    ),
    h('div', {
      key: 'meta',
      className: 'sh-tree-session-meta',
      title: node.endpointLabel,
      style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: 'var(--sh-font-12)', color: 'var(--sh-text-3)' },
    }, node.endpointLabel),
  ];
}

/** 静态名称格：保存中挂 1px accent 虚线底边，其余原样（UI §4.5「成功 → 虚线消失」）。 */
function renderSessionLabel(h, node, shown, t = translateZh, nameOnly = false) {
  // 壳里的两行会话行：名称独占第一行，端点参数已经移到第二行，不再拼成「端点（名称）」。
  const prefix = nameOnly ? shown.name : t('treeSessionLabel', { endpoint: node.endpointLabel, name: shown.name });
  return h('span', {
    key: 'label',
    className: 'sh-tree-label',
    'data-sh-rename-state': shown.pending ? 'pending' : (shown.failed ? 'failed' : 'idle'),
    style: {
      ...TREE_STYLE.label,
      ...(nameOnly ? { fontWeight: 500 } : {}),
      ...(shown.pending ? RENAME_PENDING_STYLE : {}),
    },
  }, prefix);
}

/** 两行会话行的编辑态：第一行只剩名称输入框（端点前缀已在第二行）。 */
function renderSessionNameEditing(h, editing, handlers, t = translateZh) {
  return h('span', {
    key: 'label',
    className: 'sh-tree-label sh-tree-label-editing',
    'data-sh-rename-state': 'editing',
    style: { ...TREE_STYLE.label, display: 'flex', alignItems: 'center', gap: '2px' },
  }, renderRenameEditor(h, editing, { ...(handlers.renameActions ?? {}), t }));
}

/** 编辑中的名称格：端点前缀保留，括号里换成输入框（UI §4.5 编辑态）。 */
function renderSessionLabelEditing(h, node, editing, handlers, t = translateZh) {
  return h('span', {
    key: 'label',
    className: 'sh-tree-label sh-tree-label-editing',
    'data-sh-rename-state': 'editing',
    style: { ...TREE_STYLE.label, display: 'flex', alignItems: 'center', gap: '2px' },
  },
    h('span', { key: 'prefix', className: 'sh-tree-label-prefix' }, t('treeSessionLabelOpen', { endpoint: node.endpointLabel })),
    renderRenameEditor(h, editing, { ...(handlers.renameActions ?? {}), t }),
    h('span', { key: 'suffix', className: 'sh-tree-label-suffix' }, t('treeSessionLabelClose')));
}

/**
 * 会话行的右键菜单：DSH Menu 样式——浮在指针旁的毛玻璃浮层（不再塞进行内），
 * 只剩「重命名」一项，右侧标快捷键 F2（关闭统一走右侧终端 tab 上的 ×）。
 */
function renderSessionMenu(h, node, handlers) {
  const shown = renameDisplayOf(node.session, null);
  const readOnly = handlers.readOnly === true;
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const canRename = !readOnly && canBeginRename(node.session, handlers.rename);
  const rawPoint = handlers.sessionMenuPoint !== null && typeof handlers.sessionMenuPoint === 'object'
    && handlers.sessionMenuPoint.sessionId === node.id
    ? handlers.sessionMenuPoint
    : null;
  const place = placeContextMenu(rawPoint, hoverViewport(), {
    width: MENU_ESTIMATED_WIDTH,
    height: MENU_ESTIMATED_HEIGHT,
  });
  return h('div', {
    key: `${node.nodeKey}:session-menu`,
    className: 'sh-tree-session-menu',
    'data-sh-tree-session-menu': node.id,
    role: 'menu',
    ref: typeof handlers.menuRef === 'function' ? handlers.menuRef : undefined,
    style: {
      left: `${place.left}px`,
      top: `${place.top}px`,
      maxHeight: `${place.maxHeight}px`,
    },
  },
  h('button', {
    key: 'rename',
    type: 'button',
    role: 'menuitem',
    className: 'sh-tree-session-menu-item',
    'data-sh-tree-session-menu-item': 'rename',
    disabled: !canRename,
    onClick: (event) => {
      if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation();
      if (!canRename) return;
      handlers.onSessionMenu(node.id);
      handlers.onRename(node.id, shown.name);
    },
  },
  h('span', { key: 'icon', className: 'sh-tree-session-menu-icon', 'aria-hidden': true }, h(RenameGlyph, { size: 14 })),
  h('span', { key: 'label', className: 'sh-tree-session-menu-label' }, t('renameMenu')),
  h('span', { key: 'shortcut', className: 'sh-tree-session-menu-shortcut', 'aria-hidden': true }, 'F2')));
}



/**
 * 画树（UI §4.2）。`handlers` 给的几个回调之外，这里不认识任何东西：
 * `onToggle(nodeKey)` 展开/折叠（本地即时）、`onSelect(id)` 选中会话、
 * `onNewSession()` 树头 [+ 新建] / 空态按钮（U26 无具体起点的入口）、`onMenu(node)` 行尾 ⋯、
 * `onRename(id, name)` 双击/F2/⋯ 打开行内改名（U27）。
 *
 * `rename` 是 U27 编辑器的快照（`null` = 没有改名能力，例如纯模型测试）：行内编辑器、
 * 虚线底边、danger 竖条与 toast 都从它读。
 */
export function renderSessionTree(h, tree, handlers = {}) {
  const noop = () => {};
  const bound = {
    onToggle: typeof handlers.onToggle === 'function' ? handlers.onToggle : noop,
    onSelect: typeof handlers.onSelect === 'function' ? handlers.onSelect : noop,
    onNewSession: typeof handlers.onNewSession === 'function' ? handlers.onNewSession : noop,
    // 0040：只有壳侧栏槽会传 onHistory（DSH 树头不出现新入口，既有行为不变）。
    onHistory: typeof handlers.onHistory === 'function' ? handlers.onHistory : null,
    // 验收（DSH 段头）：搜索会话的开关与输入状态；DSH 形态不传，树头保持原样。
    search: handlers.search ?? null,
    onSearchOpen: typeof handlers.onSearchOpen === 'function' ? handlers.onSearchOpen : null,
    // 0040：壳侧栏的树头用图标键（历史 / 新建）；DSH 树头保持原来的文字「+ 新建会话」。
    shellTree: handlers.shellTree === true,
    // 0040：壳侧栏里树根填满宽度；DSH 不传，保持固定 264。
    fillWidth: handlers.fillWidth === true,
    // 验收（拖动排序）：会话行序由拖拽记忆给出。
    drag: handlers.drag ?? null,
    onMenu: typeof handlers.onMenu === 'function' ? handlers.onMenu : noop,
    onRename: typeof handlers.onRename === 'function' ? handlers.onRename : noop,
    // 点击行清掉改名/关闭失败竖条（UI §9.4「保留到该行下一次被点击」）、toast 的动作。
    onClearFailed: typeof handlers.onClearFailed === 'function' ? handlers.onClearFailed : noop,
    onDismissToast: typeof handlers.onDismissToast === 'function' ? handlers.onDismissToast : noop,
    onRetryToast: typeof handlers.onRetryToast === 'function' ? handlers.onRetryToast : null,
    // U28 收口：会话行 ⋯ 菜单（重命名 / 关闭会话）一次只开一份。
    sessionMenuId: handlers.sessionMenuId ?? null,
    sessionMenuPoint: handlers.sessionMenuPoint ?? null,
    onSessionMenu: typeof handlers.onSessionMenu === 'function' ? handlers.onSessionMenu : noop,
    menuRef: typeof handlers.menuRef === 'function' ? handlers.menuRef : null,
    onHoverDismiss: typeof handlers.onHoverDismiss === 'function' ? handlers.onHoverDismiss : null,
    onSessionHoverEnter: typeof handlers.onSessionHoverEnter === 'function' ? handlers.onSessionHoverEnter : null,
    onSessionHoverLeave: typeof handlers.onSessionHoverLeave === 'function' ? handlers.onSessionHoverLeave : null,
    // U30：未分类 ⋯ 菜单与 P7 弹层的动作。
    onUncatMenu: typeof handlers.onUncatMenu === 'function' ? handlers.onUncatMenu : noop,
    onUncatCloseMenu: typeof handlers.onUncatCloseMenu === 'function' ? handlers.onUncatCloseMenu : noop,
    onUncatPrune: typeof handlers.onUncatPrune === 'function' ? handlers.onUncatPrune : noop,
    onUncatOpenArchive: typeof handlers.onUncatOpenArchive === 'function' ? handlers.onUncatOpenArchive : noop,
    onUncatCancel: typeof handlers.onUncatCancel === 'function' ? handlers.onUncatCancel : noop,
    onUncatConfirm: typeof handlers.onUncatConfirm === 'function' ? handlers.onUncatConfirm : noop,
    onUncatRetry: typeof handlers.onUncatRetry === 'function' ? handlers.onUncatRetry : noop,
    onUncatDismissToast: typeof handlers.onUncatDismissToast === 'function' ? handlers.onUncatDismissToast : noop,
    uncat: handlers.uncat ?? null,
    uncatHasArchive: handlers.uncatHasArchive === true,
    rename: handlers.rename ?? null,
    renameActions: handlers.renameActions ?? {},
    // B3：整树只读（行按钮、菜单项、新建入口一起禁用）。
    readOnly: handlers.readOnly === true,
    skeleton: handlers.skeleton === true,
    // U38：壳注入的 t（zh/en 由加载器绑定）；直接调用（单测/DSH）没有 t 时回落 zh。
    t: typeof handlers.t === 'function' ? handlers.t : translateZh,
  };
  const t = bound.t;
  const treeSize = treeMetricsOf(bound);
  const rows = [];
  // 树头（UI §4.2）：标题 + [历史] + [新建会话]。主机未运行或整树只读时入口禁用
  // （UI §4.4「主机未运行」/ §11.8 崩溃只读）。「历史」只在壳侧栏槽传入 `onHistory`
  // 时出现——DSH 的树头保持原样。
  const readOnly = bound.readOnly;
  const hostRunning = handlers.hostRunning !== false && !readOnly;
  const headTitle = h('span', {
    key: 'title',
    style: {
      flex: '1',
      minWidth: '0',
      // DSH 段头标题：14px、三级色（DSH 形态保持原来的 12px 二级色）。
      color: bound.shellTree ? 'var(--sh-text-3)' : 'var(--sh-text-2)',
      font: bound.shellTree ? 'var(--sh-font-14)' : undefined,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    },
  }, t(bound.shellTree ? 'treeWorkspace' : 'treeTitle'));
  // 验收（DSH 段头）：右侧三键——搜索会话 / 历史记录 / 新建项目；搜索开着时整行换成输入框。
  const searchState = bound.search !== null && typeof bound.search === 'object' ? bound.search : null;
  const headChildren = [];
  if (bound.shellTree && searchState !== null) {
    headChildren.push(h('input', {
      key: 'search-input',
      type: 'text',
      className: 'sh-tree-search-input',
      'data-sh-tree-search-input': 'true',
      value: searchState.value ?? '',
      placeholder: t('treeSearchPlaceholder'),
      'aria-label': t('treeSearch'),
      autoFocus: true,
      onChange: (event) => searchState.onChange(event?.target?.value ?? ''),
      onKeyDown: (event) => { if (event?.key === 'Escape') searchState.onClose(); },
      style: {
        flex: '1',
        minWidth: '0',
        height: '28px',
        padding: '0 8px',
        border: 'var(--sh-hairline) solid var(--sh-border-3)',
        borderRadius: 'var(--sh-radius-3)',
        background: 'transparent',
        color: 'var(--sh-text-1)',
        font: 'var(--sh-font-14)',
        outline: 'none',
      },
    }));
    headChildren.push(treeHeadButton(h, {
      key: 'search-close',
      action: 'search-close',
      label: t('treeSearchClose'),
      enabled: true,
      onClick: searchState.onClose,
      children: h(CloseGlyph, { size: 14 }),
    }));
  } else if (bound.shellTree) {
    if (typeof bound.onSearchOpen === 'function') {
      headChildren.push(treeHeadButton(h, {
        key: 'search',
        action: 'search',
        label: t('treeSearch'),
        enabled: true,
        onClick: bound.onSearchOpen,
        children: h(SearchGlyph, { size: 16 }),
      }));
    }
    if (bound.onHistory !== null) {
      headChildren.push(treeHeadButton(h, {
        key: 'history',
        action: 'history',
        label: t('historyShort'),
        enabled: hostRunning,
        onClick: bound.onHistory,
        children: h(HistoryGlyph, { size: 16 }),
      }));
    }
    headChildren.push(treeHeadButton(h, {
      key: 'new',
      action: 'new-session',
      label: t('treeNewProject'),
      enabled: hostRunning,
      onClick: bound.onNewSession,
      children: h(FolderPlusGlyph, { size: 16 }),
    }));
  } else {
    // DSH 的树头保持原样：文字入口「+ 新建会话」（入口与文案都不变）。
    headChildren.push(h('button', {
      key: 'new',
      type: 'button',
      className: 'sh-tree-new',
      'aria-label': t('treeNewSession'),
      'data-sh-tree-action': 'new-session',
      disabled: !hostRunning,
      style: { border: 'none', background: 'transparent', color: hostRunning ? 'var(--sh-accent)' : 'var(--sh-text-3)', cursor: hostRunning ? 'pointer' : 'not-allowed', font: 'inherit' },
      onClick: () => bound.onNewSession(),
    }, t('treeNewSession')));
  }
  rows.push(h('div', {
    key: 'sh-tree-head',
    className: 'sh-tree-head',
    // 壳侧栏段头（DSH `.sectionHeader`）：36px 高、左内边距 12、图标间距 4。
    style: {
      display: 'flex',
      alignItems: 'center',
      gap: bound.shellTree ? '4px' : '6px',
      height: `${treeSize.header}px`,
      // DSH 段头：标题左内边距 12，右侧图标几乎贴边（只留 4）。
      padding: bound.shellTree ? '0 4px 0 12px' : '0 8px',
    },
  },
    // 搜索开着时输入框顶掉标题，左右只留一个 × 收起。
    searchState !== null ? null : headTitle,
    ...headChildren,
  ));
  // B3：首帧基线未到（loading/connecting）画 6 行骨架，不落空态卡（空态只属于 `empty`）。
  if (bound.skeleton) {
    for (let index = 0; index < 6; index += 1) {
      rows.push(h('div', {
        key: `sh-tree-skeleton-${index}`,
        className: 'sh-tree-skeleton-row',
        'data-sh-tree-skeleton-row': String(index),
        style: { height: `${treeSize.sessionRow}px`, paddingLeft: bound.shellTree ? '8px' : '36px', display: 'flex', alignItems: 'center', gap: '8px' },
      },
        h('span', { key: 'dot', style: { width: '6px', height: '6px', borderRadius: '50%', background: 'var(--sh-border-3)', flex: '0 0 auto' } }),
        h('span', { key: 'bar', style: { height: '8px', width: `${64 + (index % 3) * 18}px`, borderRadius: '4px', background: 'var(--sh-bg-3)' } })));
    }
    return h('div', {
      className: 'sh-tree',
      role: 'tree',
      'aria-label': t('treeTitle'),
      'data-sh-tree': 'true',
      'data-sh-tree-skeleton': 'true',
      style: treeListStyle(bound.fillWidth),
    }, ...rows);
  }
  for (const node of tree.flat) {
    if (node.type === 'session') {
      rows.push(renderSessionRow(h, node, bound));
      // 行菜单浮在视口上（fixed），仍挂在树输出里随树重画。
      if (bound.sessionMenuId === node.id) rows.push(renderSessionMenu(h, node, bound));
      continue;
    }
    const classes = ['sh-tree-row', node.type === 'uncategorized' ? 'sh-tree-uncategorized' : 'sh-tree-project'];
    if (node.active) classes.push('sh-tree-selected');
    // 验收：未分组的图标与项目同一份文件夹素材（DSH 的文件夹标），不再用虚线框。
    // DSH 的文件夹有开/合两态，展开时换成打开态（folder-open）。
    const projectIcon = h(ProjectGlyph, { size: 14, open: node.expanded === true });
    // 壳侧栏：DSH 的项目行只有一个 16px 槽——文件夹常驻，悬停换成实心三角（CSS 切显隐）；
    // 展开时三角旋转 90°。DSH 形态仍是「线框箭头 + 图标」两格。
    const projectLead = bound.shellTree
      ? h('span', { key: 'slot', className: 'sh-tree-slot', style: TREE_STYLE.slot },
        node.expandable
          ? [
            h('span', {
              key: 'chevron',
              className: 'sh-tree-chevron',
              style: TREE_STYLE.slotGlyph,
            }, h(TriangleRightGlyph, { size: 14 })),
            h('span', {
              key: 'folder',
              className: 'sh-tree-folder',
              'data-sh-folder-active': node.childActive === true ? 'true' : 'false',
              style: TREE_STYLE.slotGlyph,
            }, h(ProjectGlyph, { size: 16, open: node.expanded === true })),
          ]
          : h('span', {
            key: 'folder',
            className: 'sh-tree-folder',
            'data-sh-folder-active': node.childActive === true ? 'true' : 'false',
            style: TREE_STYLE.slotGlyph,
          }, h(ProjectGlyph, { size: 16, open: node.expanded === true })))
      : [
        h('span', { key: 'arrow', className: 'sh-tree-arrow', style: TREE_STYLE.arrow }, node.expandable ? (node.expanded ? h(ChevronGlyph, { size: 12 }) : h(ChevronRightGlyph, { size: 12 })) : null),
        h('span', {
          key: 'icon',
          className: 'sh-tree-icon',
          'data-sh-folder-active': node.childActive === true ? 'true' : 'false',
          style: TREE_STYLE.icon,
        }, projectIcon),
      ];
    rows.push(rowButton(h, {
      node,
      className: classes.join(' '),
      height: treeSize.projectRow,
      indent: bound.shellTree ? treeSize.projectIndent : 8,
      shell: bound.shellTree,
      selected: node.active,
      expanded: node.expanded,
      expandable: node.expandable,
      onClick: () => { if (node.expandable) bound.onToggle(node.nodeKey); },
      children: [
        projectLead,
        h('span', { key: 'label', className: 'sh-tree-label', style: { ...TREE_STYLE.label, font: bound.shellTree ? 'var(--sh-font-14)' : 'var(--sh-font-13-strong)' } }, node.label),
        h('span', { key: 'count', className: 'sh-tree-count', style: TREE_STYLE.count }, String(node.count)),
        node.unread ? h('span', { key: 'unread', className: 'sh-tree-unread', style: TREE_STYLE.unreadDot }) : null,
        h('button', {
          key: 'menu',
          type: 'button',
          className: 'sh-tree-menu',
          'aria-label': t('treeSessionMenu', { name: node.label }),
          'data-sh-tree-menu': node.nodeKey,
          disabled: readOnly,
          style: { border: 'none', background: 'transparent', color: 'var(--sh-text-3)', cursor: 'pointer' },
          onClick: (event) => {
            // 行点击是展开/折叠，⋯ 只开菜单：不让一次点击同时做两件事。
            if (event !== null && typeof event === 'object' && typeof event.stopPropagation === 'function') event.stopPropagation();
            if (readOnly) return;
            // U30：未分类行的 ⋯ 打开清空菜单；项目行仍走 onMenu（菜单语义由接线方定）。
            if (node.type === 'uncategorized') bound.onUncatMenu();
            else bound.onMenu(node);
          },
        }, h(MoreGlyph, { size: 14 })),
      ],
    }));
    // U30：未分类行下方的清空菜单（开着的唯一一份；点菜单项走控制器，弹层随后由快照接管）。
    if (node.type === 'uncategorized' && bound.uncat !== null && bound.uncat.menuOpen) {
      rows.push(renderUncatMenu(h, {
        t,
        canPrune: node.count > 0 || bound.uncatHasArchive === true,
        hostRunning,
        onPrune: bound.onUncatPrune,
        onOpenArchive: bound.onUncatOpenArchive,
      }));
    }
  }
  if (tree.empty) {
    // 整树空态：不写描述性字样，只留新建动作（入口与空态卡仍是同一个）。
    rows.push(h('div', {
      key: 'sh-tree-empty',
      className: 'sh-tree-empty',
      style: { padding: '16px 12px', display: 'grid', gap: '8px', color: 'var(--sh-text-2)', font: 'var(--sh-font-13)' },
    },
      h('button', {
        key: 'new',
        type: 'button',
        className: 'sh-tree-empty-new',
        'data-sh-tree-action': 'new-session-empty',
        disabled: !hostRunning,
        style: { justifySelf: 'start', border: 'none', background: 'transparent', color: hostRunning ? 'var(--sh-accent)' : 'var(--sh-text-3)', cursor: hostRunning ? 'pointer' : 'not-allowed', font: 'inherit', padding: '0' },
        onClick: () => { if (hostRunning) bound.onNewSession(); },
      }, t('treeNewSessionAction')),
    ));
  }
  return h('div', {
    className: 'sh-tree',
    role: 'tree',
    'aria-label': t('treeTitle'),
    'data-sh-tree': 'true',
    style: treeListStyle(bound.fillWidth),
  }, ...rows, renderRenameToasts(h, bound.rename?.toasts, {
    t,
    onDismiss: bound.onDismissToast,
    onRetry: bound.onRetryToast,
  }),
  // U30：P7 弹层与 toast 画在树输出末尾（遮罩自身 fixed，落点不影响布局）。
  renderUncatPruneSheet(h, bound.uncat, {
    t,
    onCancel: bound.onUncatCancel,
    onPrune: bound.onUncatConfirm,
    onRetry: bound.onUncatRetry,
  }),
  renderUncatPruneToasts(h, bound.uncat?.toasts, {
    t,
    onDismiss: bound.onUncatDismissToast,
  }));
}
