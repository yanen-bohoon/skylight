import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  TREE_MEMORY_KEY,
  activateTreeSession,
  agentNodeKey,
  applyTreeFrame,
  branchKeyOf,
  buildSessionTree,
  collapseTree,
  endpointLabelOf,
  expandTree,
  nextTreeSelection,
  renderSessionTree,
  treeDisplayName,
  treeMemoryOf,
} from '../client-src/ui/tree.js';
import { UNCATEGORIZED_PROJECT_KEY } from '../host/project-scope.js';
import { ACTION_LIST, EVENT_NAMES } from '../host/protocol.js';

/**
 * U25 会话树：模型层是纯函数，只认 §3.1 的冻结投影。这一份用例守的是**模型**，
 * 不是 DOM：分组、排序、聚合徽标、未读清零、closed 不进树，全部可以直接调。
 *
 * 每张构造的会话都只带冻结字段（`id sessionType name project agent openedBy openedAt
 * state active unread presence` + 端点），与主机投影同形。
 */
function session(overrides = {}) {
  return {
    id: 's1',
    sessionType: 'serial',
    name: 'COM3 #1',
    project: 'dsh-io-workbench',
    agent: 'Claude Code',
    openedBy: 'agent',
    openedAt: 1000,
    state: 'open',
    active: false,
    unread: false,
    presence: 'online',
    path: 'COM3',
    baudRate: 115200,
    ...overrides,
  };
}

function ssh(overrides = {}) {
  return session({
    id: 'ssh1',
    sessionType: 'ssh',
    name: 'dev1@10.0.0.5:22 #1',
    path: '',
    baudRate: 0,
    host: '10.0.0.5',
    port: 22,
    user: 'dev1',
    ...overrides,
  });
}

const ids = (nodes) => nodes.map((node) => node.id);

/** 树里所有会话行（不只看可见行：折叠的项目不在 `flat` 里，但模型里仍在）。 */
function everySessionRow(tree) {
  const rows = [...tree.projects.flatMap((project) => project.agents.flatMap((agent) => agent.sessions))];
  return [...rows, ...tree.uncategorized.sessions];
}

// ---------------------------------------------------------------------------
// displayName（§3.5 + UI §4.0.2）：兜底名由主机给，壳只读 name，不派生序号。
// ---------------------------------------------------------------------------

test('tree: displayName is computed in the shell and never sent to the host', () => {
  const tree = buildSessionTree([
    // 主机已经给过兜底名：壳原样显示，不再拼 `COM3 #1`，也不按兄弟位序重编号。
    session({ id: 'a', name: 'COM3 #2', path: 'COM3', openedAt: 3000 }),
    session({ id: 'b', name: '烧录-温控板', path: 'COM3', openedAt: 2000 }),
    session({ id: 'c', name: 'COM3 #1', path: 'COM3', openedAt: 1000 }),
    ssh({ id: 'd', openedAt: 1500 }),
  ]);
  const rows = everySessionRow(tree);
  assert.deepEqual(ids(rows).length, 4);
  const byId = new Map(rows.map((node) => [node.id, node]));

  assert.equal(byId.get('a').displayName, 'COM3 #2', 'displayName 就是主机投影里的 name');
  assert.equal(byId.get('b').displayName, '烧录-温控板');
  // 同端点的兄弟序号只影响显示顺序，不参与命名：位序 1 的那条仍叫它自己的名字。
  assert.equal(byId.get('c').displayName, 'COM3 #1');
  assert.equal(byId.get('d').displayName, 'dev1@10.0.0.5:22 #1');

  // 端点副信息才是壳算的显示派生量（§4.0.2），两种会话各一种格式，只用于显示。
  assert.equal(byId.get('a').endpointLabel, 'COM3 · 115200');
  assert.equal(byId.get('d').endpointLabel, 'dev1@10.0.0.5:22');
  assert.equal(endpointLabelOf(session({ baudRate: 9600 })), 'COM3 · 9600');

  // 节点文本 = 端点（name）——括号里只有 name 本身。
  assert.equal(byId.get('a').label, 'COM3 · 115200（COM3 #2）');

  // 模型只读 name。给一条 name 为空的投影，也绝不自己造名字：空就是空，
  // 唯一合法来源是主机（§3.5 投影里 name 永不为空）。
  const empty = session({ id: 'e', name: '' });
  assert.equal(treeDisplayName(empty), '');
  const withoutName = { ...session({ id: 'f' }), name: undefined };
  assert.equal(treeDisplayName(withoutName), '');

  // 「壳算 displayName、但不发给主机」：树里不出现 siblingIndex / 自拼兜底名那两种字段，
  // 动作面也只有 sessions.activate 一个（U25 不新增写入路径）。
  assert.equal('siblingIndex' in byId.get('a'), false, '位序不是树的字段，更不进 RPC');
  assert.equal(ACTION_LIST.filter((name) => name === 'sessions.activate').length, 1);
  const source = readFileSync(path.join(import.meta.dirname, '..', 'client-src/ui/tree.js'), 'utf8');
  assert.equal(source.includes('siblingIndex'), false, 'shell must not compute the fallback ordinal');
  assert.equal(/#\$\{/.test(source), false, 'shell must not concatenate "#n" fallback names');
});

// ---------------------------------------------------------------------------
// 聚合徽标：任一子会话 unread → 项目 / agent 行蓝点（UI §1.3 / §11.6）。
// ---------------------------------------------------------------------------

test('tree: unread on any child marks project and agent dots', () => {
  const tree = buildSessionTree([
    // 项目 1 · agent A：一条未读；agent B：都读过。
    session({ id: 'a1', agent: 'Agent A', openedAt: 1000, unread: true }),
    session({ id: 'a2', agent: 'Agent A', openedAt: 2000 }),
    session({ id: 'b1', agent: 'Agent B', openedAt: 3000 }),
    // 项目 2：全部已读 → 项目行不带点。
    session({ id: 'p2s1', project: 'other', agent: 'Agent C', openedAt: 4000 }),
    // 未分类：一条未读 → 未分类行带点（不分 agent 层）。
    session({ id: 'u1', project: '', agent: 'Agent D', openedAt: 5000, unread: true }),
  ]);
  const project = (name) => tree.projects.find((node) => node.project === name);
  const agentOf = (projectName, agentName) => project(projectName).agents
    .find((node) => node.agent === agentName);

  assert.equal(project('dsh-io-workbench').unread, true, '任一子会话未读 → 项目行蓝点');
  assert.equal(agentOf('dsh-io-workbench', 'Agent A').unread, true, 'agent 行同样带点');
  assert.equal(agentOf('dsh-io-workbench', 'Agent B').unread, false, '已读的 agent 不带点');
  assert.equal(project('other').unread, false);
  assert.equal(agentOf('other', 'Agent C').unread, false);
  assert.equal(tree.uncategorized.unread, true, '未分类行按直接子会话聚合');

  // 未读由主机拥有（§3.1 E13）：模型只读，不改。
  assert.equal(tree.projects.find((node) => node.project === 'dsh-io-workbench').sessions.length, 3);

  // 选中高亮只跟 `active`（§3.1）：同一条会话 active 时行上带选中标记，
  // 但未读点本身仍是主机字段——壳不在这里把它清零（清零走 session.active 事件）。
  const activeTree = buildSessionTree([session({ id: 'x', active: true, unread: true })]);
  const activeRow = activeTree.projects[0].agents[0].sessions[0];
  assert.equal(activeRow.active, true, 'active=true → 选中高亮');
  assert.equal(activeRow.unread, true, '壳不直接改 unread 字段');
});

// ---------------------------------------------------------------------------
// 选中即已读：调用 sessions.activate（U23 接缝），unread 清零由主机 E12 回来。
// ---------------------------------------------------------------------------

function recordingSeam(answer = { ok: true, value: { activeSessionId: 's2', unreadCleared: ['s2'] } }) {
  const calls = [];
  const seam = {
    rpc(action, params) {
      calls.push({ action, params });
      return Promise.resolve(answer);
    },
    events() {
      throw new Error('the tree never opens the event stream');
    },
    stream() {
      throw new Error('the tree never opens a stream');
    },
  };
  return { seam, calls };
}

test('tree: selecting a session clears unread via sessions.activate', async () => {
  const sessions = [
    session({ id: 's1', openedAt: 2000 }),
    session({ id: 's2', openedAt: 1000, unread: true }),
  ];
  const { seam, calls } = recordingSeam();

  const result = await activateTreeSession(seam, 's2');
  // 参数名按冻结契约 §4.4 B 的 `{sessionId: string|null}`，不是 `{id}`：主机按契约解参，
  // 名字错了会在接线那一刻变成 session/not-found。
  assert.deepEqual(calls, [{ action: 'sessions.activate', params: { sessionId: 's2' } }],
    '选中只发 sessions.activate，参数是 {sessionId}（project/agent 不是参数）');
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.unreadCleared, ['s2'], '清零是主机的回答，不是壳自己算的');

  // 树本身不变：模型不持有未读，也就不可能在点击那一瞬间偷偷把字段改成 false。
  // （s2 是较旧的那条，排在下一行——"还是未读"看的是模型里的行，不是光标位置。）
  const before = buildSessionTree(sessions).projects[0].agents[0].sessions;
  assert.deepEqual(before.map((row) => [row.id, row.unread]), [['s1', false], ['s2', true]], '点击前仍是未读');
  assert.equal('unread' in result, false, '模型不返回第二份会话状态');

  // 主机 E12 回来之后才见得到清零：重新构树即可（事件 → 新投影 → 新树）。
  const after = buildSessionTree(sessions.map((item) => (item.id === 's2' ? { ...item, unread: false } : item)));
  assert.equal(after.projects[0].agents[0].sessions[0].unread, false);
  assert.equal(after.projects[0].unread, false);

  // 空 id 不发请求（一次点击不该换来一条会失败的写入）。
  const untouched = recordingSeam();
  assert.deepEqual(await activateTreeSession(untouched.seam, ''), { ok: false, error: { code: 'tree/selection-required' } });
  assert.deepEqual(untouched.calls, []);

  // 失败回执原样透传：壳不改写主机的码，也不在壳里回滚未读（未读没人改过）。
  const failing = recordingSeam({ ok: false, error: { code: 'session/not-found', message: 'gone' } });
  assert.deepEqual(await activateTreeSession(failing.seam, 's9'), {
    ok: false,
    error: { code: 'session/not-found', message: 'gone' },
  });

  // 键盘切换（↑/↓）与点击是同一处：只算下一个 id，选中动作仍走同一个 activate。
  const ordered = ['s1', 's2', 'u1'];
  assert.equal(nextTreeSelection(ordered, null, 1), 's1', '没有选中时从第一行开始');
  assert.equal(nextTreeSelection(ordered, 's1', 1), 's2');
  assert.equal(nextTreeSelection(ordered, 'u1', 1), 'u1', '到底不动');
});

// ---------------------------------------------------------------------------
// E12 / E13：事件帧进树（§4.5 规则 5：这两类只带 id；E13 带 `{id, unread}`）。
// ---------------------------------------------------------------------------

const UP_FRAME = (type, data) => ({ v: 1, seq: 1, at: 0, type, data });

test('tree: E13 session.unread sets the row dot and a later select clears it via E12', () => {
  const base = [
    session({ id: 's1', project: 'p', agent: 'A', openedAt: 2000 }),
    session({ id: 's2', project: 'p', agent: 'A', openedAt: 1000 }),
  ];
  const dots = (tree) => ({
    project: tree.projects[0].unread,
    agent: tree.projects[0].agents[0].unread,
    row: tree.projects[0].agents[0].sessions.find((row) => row.id === 's2').unread,
  });

  // ① 设备输出到达而该会话非 active：E13 `{id, unread:true}` 只带 id，也必须实时落点。
  const raised = applyTreeFrame(base, UP_FRAME('session.unread', { id: 's2', unread: true }));
  assert.deepEqual(dots(buildSessionTree(raised)), { project: true, agent: true, row: true },
    'E13 未读 → 行上蓝点，项目与 agent 聚合点同时亮');
  // 只动目标会话：别的行、别的字段都原样（帧不带整条投影，不许把别的字段清空）。
  assert.deepEqual(
    raised.map((entry) => [entry.id, entry.unread, entry.state, entry.name]),
    [['s1', false, 'open', 'COM3 #1'], ['s2', true, 'open', 'COM3 #1']],
  );

  // ② 选中 → 只发 sessions.activate；蓝点不在这里消失（清零是主机的事，§3.1）。
  const { seam, calls } = recordingSeam({ ok: true, value: { activeSessionId: 's2', unreadCleared: ['s2'] } });
  const selecting = activateTreeSession(seam, 's2');
  assert.deepEqual(calls.map((call) => [call.action, call.params]), [['sessions.activate', { sessionId: 's2' }]]);
  assert.equal(dots(buildSessionTree(raised)).row, true, '点击那一刻未读还在（主机没回话）');

  // ③ 主机回 E12：`{activeSessionId, unreadCleared}` → 该行选中；unreadCleared 里的会话
  //    清零（E12 的同一帧就能灭点，不必再等一条 E13）。
  return selecting.then((answer) => {
    let next = applyTreeFrame(raised, UP_FRAME('session.active', answer.value));
    assert.deepEqual(
      buildSessionTree(next).projects[0].agents[0].sessions.map((row) => [row.id, row.active, row.unread]),
      [['s1', false, false], ['s2', true, false]],
      'E12 挪选中指针 + 按 unreadCleared 清零',
    );
    assert.deepEqual(dots(buildSessionTree(next)), { project: false, agent: false, row: false },
      'E12 一到，行点与项目/agent 聚合点同时灭');
    // E13 `{id, unread:false}` 单独到达是同一结果的另一条路（主机重连回放里可能只有它）。
    const replayed = applyTreeFrame(raised, UP_FRAME('session.unread', { id: 's2', unread: false }));
    assert.deepEqual(dots(buildSessionTree(replayed)), { project: false, agent: false, row: false },
      '清零后行点与聚合点全灭');

    // ④ 再收到一条新的 E13 `{id, unread:true}` 会重新点亮（未读是主机说了算的当前值）。
    const relit = applyTreeFrame(replayed, UP_FRAME('session.unread', { id: 's2', unread: true }));
    assert.deepEqual(dots(buildSessionTree(relit)), { project: true, agent: true, row: true });

    // ⑤ 未知 id 的 E13 不许凭空造出一条会话；没有 unread 布尔值的 E13 不猜。
    const ghost = applyTreeFrame(base, UP_FRAME('session.unread', { id: 'nope', unread: true }));
    assert.deepEqual(ghost.map((entry) => entry.id), ['s1', 's2'], 'E13 不改树的成员');
    assert.equal(applyTreeFrame(base, UP_FRAME('session.unread', { id: 's2' })).at(1).unread, false,
      '没有 unread 布尔值的 E13 不猜');
  });
});

// ---------------------------------------------------------------------------
// 未分类不分 agent 层，但 agent 名以行内徽标显示（UI §1.3）；没有 agent 就不画徽标。
// ---------------------------------------------------------------------------

test('tree: uncategorized rows show the agent inline badge and omit it when empty', () => {
  // 最小的元素记录器：只关心 type/props/children，与 React 无关。
  let nextKey = 0;
  const render = (type, props, ...children) => ({ key: nextKey++, type, props: props ?? {}, children: children.flat(Infinity) });
  const walk = (node, out = []) => {
    if (node === null || typeof node !== 'object') return out;
    out.push(node);
    // 0040：树的图标来自 `ui/glyphs`（真 React 元素，children 在 props 里），
    // 与这份最小记录器的 `children` 形状并存。
    for (const child of node.children ?? node.props?.children ?? []) walk(child, out);
    return out;
  };
  const tree = buildSessionTree([
    session({ id: 'u1', project: '', agent: 'Claude Code', openedAt: 2000 }),
    session({ id: 'u2', project: '', agent: '', openedAt: 1000 }),
  ]);
  const rendered = renderSessionTree(render, tree, { onSelect: () => {}, onToggle: () => {} });
  const badges = walk(rendered).filter((node) => node.props['data-sh-tree-agent'] !== undefined);

  assert.deepEqual(badges.map((node) => node.props['data-sh-tree-agent']), ['Claude Code'],
    '只有带 agent 的未分类会话画行内徽标（agent 为空的会话不画）');
  assert.deepEqual(badges[0].children, ['Claude Code'], '徽标文本就是投影里的 agent 名，不加修饰');
  // 行内徽标不是第二个 agent 层：未分类行依旧没有 agents 键、会话列表也不多出节点。
  assert.equal('agents' in tree.uncategorized, false);
  assert.deepEqual(tree.uncategorized.sessions.map((node) => node.id), ['u1', 'u2']);
});


// ---------------------------------------------------------------------------
// closed 不进树（§3.4 硬规则 ①；UI §1.3）。
// ---------------------------------------------------------------------------

test('tree: closed sessions never render', () => {
  const tree = buildSessionTree([
    session({ id: 'open1', state: 'open', openedAt: 4000 }),
    session({ id: 'opening1', state: 'opening', openedAt: 3000 }),
    session({ id: 'closing1', state: 'closing', openedAt: 2000 }),
    session({ id: 'error1', state: 'error', openedAt: 1000 }),
    session({ id: 'closed1', state: 'closed', openedAt: 5000 }),
    // 只有一个 closed 会话的项目整个不出现；未分类只剩空态。
    session({ id: 'closed2', project: 'only-closed', state: 'closed' }),
    session({ id: 'closed3', project: '', state: 'closed' }),
  ]);
  const rendered = everySessionRow(tree);
  assert.deepEqual(ids(rendered), ['open1', 'opening1', 'closing1', 'error1']);
  assert.equal(rendered.some((node) => node.id.startsWith('closed')), false);
  assert.deepEqual(tree.projects.map((node) => node.project), ['dsh-io-workbench'], '只有 closed 会话的项目不进树');
  assert.equal(tree.uncategorized.sessions.length, 0);
  assert.equal(tree.uncategorized.empty, true);

  // 空输入的树永远是「只有未分类」：未分类常驻、末位（UI §1.6）。
  const empty = buildSessionTree([]);
  assert.deepEqual(empty.projects, []);
  assert.equal(empty.uncategorized.empty, true);
  assert.equal(empty.count, 0);
});

// ---------------------------------------------------------------------------
// 排序 / 空态 / 展开记忆（建议用例，UI §1.3 / §4.2）。
// ---------------------------------------------------------------------------

test('tree: projects sort by last activity, agents by attachedAt, sessions newest first', () => {
  const tree = buildSessionTree([
    session({ id: 'a-early', project: 'alpha', agent: 'A1', openedAt: 100 }),
    session({ id: 'a-late', project: 'alpha', agent: 'A1', openedAt: 900 }),
    session({ id: 'a-mid', project: 'alpha', agent: 'A1', openedAt: 500 }),
    // alpha 最近活动 = 900；beta = 950 更晚 → beta 在前。
    session({ id: 'b1', project: 'beta', agent: 'B1', openedAt: 950 }),
  ]);
  assert.deepEqual(tree.projects.map((node) => node.project), ['beta', 'alpha']);
  assert.deepEqual(ids(tree.projects[1].agents[0].sessions), ['a-late', 'a-mid', 'a-early'], 'openedAt 倒序，新在上');

  // agent 排序：attachedAt 升序；历史 agent（没有 attach 时间）排最后、按名称。
  const agents = buildSessionTree([
    session({ id: 'x', project: 'p', agent: 'b-agent', openedAt: 10 }),
    session({ id: 'y', project: 'p', agent: 'a-agent', openedAt: 20 }),
    session({ id: 'z', project: 'p', agent: 'c-agent', openedAt: 30 }),
  ], {
    agents: [{ name: 'c-agent', project: 'p', attachedAt: 5000 }],
  });
  assert.deepEqual(
    agents.projects[0].agents.map((node) => node.agent),
    ['c-agent', 'a-agent', 'b-agent'],
    '有 attachedAt 的在前（升序），没有的（历史 agent）按名称排最后',
  );
  // §3.3：attachedAt 缺省 = 该 agent 名下最早的 openedAt（树自己聚合出来）。
  const aggregated = agents.projects[0].agents.find((node) => node.agent === 'a-agent');
  assert.equal(aggregated.attachedAt, 20);
  assert.equal(aggregated.attachedAtKnown, false);
  const joined = agents.projects[0].agents.find((node) => node.agent === 'c-agent');
  assert.equal(joined.attachedAtKnown, true, 'agent 表里给的时间优先');

  // 未分类固定末位，且不分 agent 层。
  const uncategorized = buildSessionTree([
    session({ id: 'u-new', project: '', agent: 'Z', openedAt: 9999 }),
    session({ id: 'u-old', project: '', agent: 'Y', openedAt: 1 }),
    session({ id: 'p1', project: 'alpha', agent: 'A1', openedAt: 1 }),
  ]);
  assert.deepEqual(uncategorized.projects.map((node) => node.project), ['alpha']);
  assert.deepEqual(ids(uncategorized.uncategorized.sessions), ['u-new', 'u-old']);
  assert.equal('agents' in uncategorized.uncategorized, false, '未分类没有 agent 层');
  assert.equal(uncategorized.uncategorized.sessions[0].agent, 'Z', 'agent 名留在会话行上');

  // 分支键（§4.0.2）与行文本：未分类也按同一规则给出空串分支。
  assert.equal(branchKeyOf(session({ project: 'p', agent: 'a' })), 'p\u0000a');
  assert.equal(branchKeyOf(session({ project: '', agent: 'a' })), '\u0000a');
});

test('tree: empty branches render the fixed empty lines', () => {
  const tree = buildSessionTree([
    session({ id: 'a1', project: 'alpha', agent: 'A1', openedAt: 10 }),
  ], {
    // agent 表里有一个还没有会话的 agent（刚连上、还没开会话）。
    agents: [{ name: 'A2', project: 'alpha', attachedAt: 1 }],
  });
  const [alpha] = tree.projects;
  assert.deepEqual(alpha.agents.map((node) => node.agent), ['A2', 'A1']);
  const emptyAgent = alpha.agents[0];
  assert.equal(emptyAgent.empty, true);
  assert.equal(emptyAgent.sessions.length, 0);
  assert.equal(emptyAgent.emptyText, '还没有会话', 'agent 展开无会话：一行「还没有会话 · [+ 在此新建]」');
  // 验收：分组名与空态文案都改成 DSH 的「未分组」（空态已不再渲染，字段仍归模型）。
  assert.equal(tree.uncategorized.emptyText, '没有未分组的会话');

  // 一个项目都不剩时的整树空态（UI §6.6）。UI 即表达：只留标题，不再附引导句。
  const bare = buildSessionTree([]);
  assert.equal(bare.empty, true);
  assert.equal(bare.emptyTitle, '还没有会话');
  assert.equal('emptyBody' in bare, false);
});

test('tree: expansion is local, remembered, and arrows do not turn on empty rows', () => {
  const tree = buildSessionTree([
    session({ id: 's1', project: 'alpha', agent: 'A1', openedAt: 100, active: true }),
    session({ id: 's2', project: 'beta', agent: 'B1', openedAt: 200 }),
  ], {
    agents: [{ name: 'A2', project: 'alpha', attachedAt: 1 }],
  });
  const alpha = tree.projects.find((node) => node.project === 'alpha');
  const beta = tree.projects.find((node) => node.project === 'beta');
  assert.equal(alpha.expanded, true, '含 active 会话的项目默认展开');
  assert.equal(beta.expanded, false, '其余默认折叠');
  assert.equal(alpha.agents.find((node) => node.agent === 'A1').expanded, true, '含 active 会话的 agent 展开');
  assert.equal(tree.uncategorized.expanded, true, '未分类常展开');
  assert.equal(tree.uncategorized.expandable, false, '未分类不参与折叠记忆');

  // 局部记忆：折叠写进本地表，重新构树时以本地表为准（不回落默认值）。
  const storage = new Map();
  const memory = treeMemoryOf({ getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) });
  assert.equal(TREE_MEMORY_KEY.startsWith('io-workbench.'), true, '键名带命名空间');
  const collapsed = collapseTree(memory, tree, 'p:alpha');
  assert.equal(collapsed, true);
  const remembered = treeMemoryOf({ getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) });
  const rerendered = buildSessionTree([
    session({ id: 's1', project: 'alpha', agent: 'A1', openedAt: 100, active: true }),
  ], { expanded: remembered });
  assert.equal(rerendered.projects[0].expanded, false, '折叠记忆覆盖「含 active 就展开」的默认值');
  const reopened = expandTree(memory, tree, 'p:alpha');
  assert.equal(reopened, true);
  assert.equal(buildSessionTree([
    session({ id: 's1', project: 'alpha', agent: 'A1', openedAt: 100 }),
  ], { expanded: treeMemoryOf({ getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }) })
    .projects[0].expanded, true);

  // 没有子项的 agent 行：箭头不转，点击也不写记忆。
  const a2 = alpha.agents.find((node) => node.agent === 'A2');
  assert.equal(a2.expandable, false);
  const before = storage.size;
  assert.equal(collapseTree(memory, tree, 'a:alpha/A2'), false, '无子项时折叠是空操作');
  assert.equal(storage.size, before, '空行不写展开态');

  // 记忆对象与存储无关时也不炸：本地存储坏了，树照常渲染。
  const broken = treeMemoryOf({ getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
  assert.deepEqual(broken.entries, {});
  assert.equal(collapseTree(broken, tree, 'p:alpha'), true);
  const fromNull = treeMemoryOf(null);
  assert.deepEqual(fromNull.entries, {}, '没有存储时记忆从空表开始');
  collapseTree(fromNull, tree, 'p:alpha');
  assert.equal(fromNull.entries['p:alpha'].expanded, false);

  // 未分类的键照 §4.0.2 的 nodeKey 走（`p:` 前缀），不是项目名。
  const visible = tree.flat.filter((node) => node.type === 'session').map((node) => node.nodeKey);
  assert.deepEqual(visible, ['s:s1'], '可见行只含展开分支下的会话（beta 默认折叠，s2 不在可见行序里）');
  assert.deepEqual(tree.projects.map((node) => node.nodeKey), ['p:beta', 'p:alpha']);
  assert.equal(tree.uncategorized.nodeKey, 'p:uncategorized');
});

// ---------------------------------------------------------------------------
// 冻结字段边界：树只认 §3.1 的投影，事件/动作名从常量表来（不抄字面量）。
// ---------------------------------------------------------------------------

test('tree: only sessions.activate and the frozen event names are involved', () => {
  const used = new Set(['sessions.activate']);
  for (const action of used) assert.ok(ACTION_LIST.includes(action), `${action} is a frozen action`);
  const events = ['session.active', 'session.unread', 'sessions.reset'];
  for (const name of events) assert.ok(EVENT_NAMES.includes(name), `${name} is a frozen event`);

  // 未知会话种类不猜：sessionType 只有两种（§3.1），其余一律按串口端点格式显示。
  assert.equal(endpointLabelOf({ sessionType: 'ssh', user: 'u', host: 'h', port: 2222 }), 'u@h:2222');
  assert.equal(endpointLabelOf({ sessionType: 'ssh', user: 'u', host: 'h' }), 'u@h:22', '缺端口按 22');
  assert.equal(endpointLabelOf({ sessionType: 'serial', path: 'COM9' }), 'COM9', '缺波特率只剩路径');
});
