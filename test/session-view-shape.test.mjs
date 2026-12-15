import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_SESSION_VIEW,
  buildSessionView,
  createEmptySessionView,
} from '../client-src/model/session-view.js';
import { EMPTY_SERIAL_SNAPSHOT } from '../client-src/lib/snapshots.js';
import { EMPTY_LINES } from '../client-src/lib/settings-constants.js';
import { boot, makeRouter, prepare, sessionList } from './client-harness.mjs';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry } from '../host/session-registry.js';
import { GLOBAL_SCOPE, UNCATEGORIZED_PROJECT_KEY, resolveScope } from '../host/project-scope.js';
import { buildSessionTree } from '../client-src/ui/tree.js';

/**
 * 会话视图的权威性：形状只由 `session-view.js` 定义一次。
 *
 * 这三条用例看守的是形状契约，不是某个内部实现细节：
 * - 空视图与 `buildSessionView` 的键集必须一致，否则空态会悄悄少字段；
 * - 同义字段只留一个名字，避免「两个都对、改一个漏一个」；
 * - `getSnapshot()` 顶层就是当前视图本身，而不是第二份手抄字段表。
 */
const VIEW_OPTIONS = { portFor: () => null, offlineDurationMs: () => 0 };

function record(overrides = {}) {
  return {
    id: 's1',
    transport: 'serial',
    path: 'COM18',
    label: '',
    baudRate: 115200,
    kind: 'native',
    stableId: 'COM18',
    presencePolicy: 'strict',
    absenceTimeoutMs: 0,
    reconnectDelaysMs: [250, 500],
    lastSeen: null,
    offlineSince: null,
    reconnectAttempt: null,
    restoredAt: null,
    restoredFromPath: '',
    state: 'connected',
    statusMessage: '',
    streamFrozen: false,
    frozenFrames: 0,
    frozenReconcile: null,
    closeFailure: null,
    error: null,
    external: false,
    socket: null,
    lines: EMPTY_LINES,
    paused: false,
    pendingLineCount: 0,
    autoScroll: true,
    hexView: false,
    logScrollTop: 0,
    logViewportHeight: 0,
    logRowHeight: 27,
    logTrimToken: 0,
    logFollow: true,
    droppedLines: 0,
    streamGapLines: 0,
    streamSilentMs: 0,
    streamStateStale: false,
    bytesPerSecond: 0,
    linesPerSecond: 0,
    rawMode: false,
    levelFilter: new Set(),
    tagFilter: '',
    tagMode: 'prefix',
    includeFilter: '',
    excludeFilter: '',
    search: '',
    selected: new Set(),
    copyStatus: '',
    filtersOpen: false,
    searchOpen: false,
    sendDraft: {
      text: '',
      mode: 'text',
      lineEnding: 'CRLF',
      encoding: 'UTF-8',
      charset: 'UTF-8',
      status: '',
      error: '',
      bytesWritten: null,
    },
    sendStatus: '',
    sendError: '',
    lastBytesWritten: null,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    flow: 'none',
    rts: false,
    dtr: false,
    autoReconnect: true,
    maxLines: 100000,
    ...overrides,
  };
}

test('会话视图只有一份形状：空视图与构建出的视图键集一致', () => {
  const view = buildSessionView(record(), VIEW_OPTIONS);
  assert.deepEqual(Object.keys(view).sort(), Object.keys(EMPTY_SESSION_VIEW).sort());
  assert.equal(createEmptySessionView(), EMPTY_SESSION_VIEW, '空视图是同一个冻结对象，不是两份相等副本');
  assert.deepEqual(
    Object.keys(EMPTY_SERIAL_SNAPSHOT).filter(key => key in EMPTY_SESSION_VIEW).sort(),
    Object.keys(EMPTY_SESSION_VIEW).sort(),
    '空快照复合了视图的全部字段',
  );
  for (const key of Object.keys(EMPTY_SESSION_VIEW)) {
    assert.equal(EMPTY_SERIAL_SNAPSHOT[key], EMPTY_SESSION_VIEW[key], `EMPTY_SERIAL_SNAPSHOT.${key} 来自空视图`);
  }
});

test('同义字段只剩一个名字', () => {
  const view = buildSessionView(record({ levelFilter: new Set(['E']), external: true }), VIEW_OPTIONS);
  assert.deepEqual([...view.levelFilter], ['E']);
  assert.equal('levels' in view, false, 'levelFilter 与 levels 只留 levelFilter');
  assert.equal(view.external, true);
  assert.equal('externalSessionAttached' in view, false, 'external 与 externalSessionAttached 只留 external');
});

test('getSnapshot 顶层直接展开当前会话视图', async () => {
  const booted = await prepare(boot({
    router: makeRouter({
      'serialLog/session/list': { ok: true, value: { sessions: sessionList(['s1', 's2']) } },
    }),
  }));
  const snapshot = booted.logModel.getSnapshot();
  const active = snapshot.sessions.find(item => item.id === snapshot.activeSessionId);
  assert.ok(active, '有活动会话');
  // 不抽查几个键：快照顶层必须展开**整份**当前视图，键集合与空视图完全一致。
  const viewKeys = Object.keys(EMPTY_SESSION_VIEW);
  assert.deepEqual(Object.keys(active).sort(), [...viewKeys].sort(), '会话视图与空视图键集完全一致');
  assert.deepEqual(
    Object.keys(snapshot).filter(key => viewKeys.includes(key)).sort(),
    [...viewKeys].sort(),
    '快照顶层必须覆盖当前视图的全部字段（少一个就是第二份手抄字段表）',
  );
  for (const key of viewKeys) {
    assert.equal(snapshot[key], active[key], `snapshot.${key} 必须是当前视图的字段`);
  }
  assert.equal(snapshot.external, active.external);
  assert.equal(snapshot.state, active.state);
  assert.equal('levels' in snapshot, false);
  assert.equal('externalSessionAttached' in snapshot, false);
});

// ---------------------------------------------------------------------------
// 主机侧会话投影（契约 §3.1 / §3.5 / §3.7 / §3.8，U9）：11 个冻结字段对串口与
// SSH 两类条目在同一处合成，`sessionType` 说会话种类、`kind` 说芯片形态。
// ---------------------------------------------------------------------------

/** §3.1 的 11 个冻结字段。 */
const FROZEN_FIELDS = [
  'id',
  'sessionType',
  'name',
  'project',
  'agent',
  'openedBy',
  'openedAt',
  'state',
  'active',
  'unread',
  'presence',
];

/** §3.5 的 endpointBase：串口是路径，SSH 是 `user@host:port`。 */
const SSH_ENDPOINT = 'dev1@10.0.0.5:22';

/** 两个文件共用的假会话：串口只报芯片分类，SSH 只报终端元数据，都不认识 name。 */
function fakeSerialSession(options, state) {
  return {
    getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate, kind: options.kind }),
    getState: () => state,
    async open() {},
    async close() {},
  };
}

function fakeSshSession(options, state) {
  const info = {
    id: options.id,
    transport: 'ssh',
    terminal: true,
    host: options.host,
    user: options.user,
    port: options.port,
    label: `${options.user}@${options.host}`,
    cols: 80,
    rows: 24,
  };
  return {
    getInfo: () => info,
    getState: () => state,
    async open() {},
    async close() {},
  };
}

function projectionHarness({ serialState = 'connected', sshState = 'connected', registry = new SessionRegistry() } = {}) {
  const service = new SerialLogService({
    createSession: (options) => fakeSerialSession(options, serialState),
    createSshTerminalSession: (options) => fakeSshSession(options, sshState),
    registry,
  });
  return { service, registry };
}

/** 一份串口 + 一份 SSH，两者都在调用方作用域里。 */
async function openBoth(harness, scope = GLOBAL_SCOPE) {
  const serial = await harness.service.open({ path: 'COM3', baudRate: 115200, kind: 'native', scope });
  const ssh = await harness.service.openSshTerminal({ host: '10.0.0.5', user: 'dev1', port: 22, scope });
  return { serial, ssh };
}

test('projection: 11 frozen fields present on both session types', async () => {
  const harness = projectionHarness();
  await openBoth(harness);

  const listed = harness.service.listSessions({ scope: GLOBAL_SCOPE });
  assert.deepEqual(listed.map((entry) => entry.sessionType), ['serial', 'ssh']);
  for (const entry of listed) {
    for (const field of FROZEN_FIELDS) {
      assert.equal(field in entry, true, `${entry.sessionType} 条目缺 ${field}`);
    }
    assert.equal(typeof entry.id, 'string');
    assert.equal(entry.name.trim().length > 0, true, 'name 永不为空');
    assert.equal(entry.project, UNCATEGORIZED_PROJECT_KEY, '未给项目 = 默认（未分类）项目，取自契约常量而非字面量');
    assert.equal(entry.agent, null, '未登记的 agent 是 null，不是空串');
    assert.equal(entry.openedBy, 'human');
    assert.equal(Number.isInteger(entry.openedAt), true);
    assert.equal(entry.state, 'open', '公开状态，不是内部 connected');
    assert.equal(entry.active, false);
    assert.equal(entry.unread, false);
    assert.equal(entry.presence, 'online');
  }
  // 端点字段照旧在：投影不是把旧字段换掉，而是在上面补齐 11 个字段。
  assert.equal(listed[0].path, 'COM3');
  assert.equal(listed[0].baudRate, 115200);
  assert.equal(listed[1].host, '10.0.0.5');
  assert.equal(listed[1].label, 'dev1@10.0.0.5');

  // 状态与 presence 跟着 §3.4 的表走，而不是原样透传内部状态名。
  const cold = projectionHarness({ serialState: 'waiting-device', sshState: 'connecting' });
  await openBoth(cold);
  const [serial, ssh] = cold.service.listSessions({ scope: GLOBAL_SCOPE });
  assert.deepEqual([serial.state, serial.presence], ['open', 'offline'], 'waiting-device 是会话还活着、设备离线');
  assert.deepEqual([ssh.state, ssh.presence], ['opening', 'online']);
});

test('projection: serial and ssh entries both carry sessionType and kind as two distinct keys', async () => {
  const harness = projectionHarness();
  await openBoth(harness);
  const [serial, ssh] = harness.service.listSessions({ scope: GLOBAL_SCOPE });

  // 同一个扁平对象里两个键并存，一个都不省、不互相顶替（K1）。
  for (const entry of [serial, ssh]) {
    assert.equal('sessionType' in entry, true, 'sessionType 在两类条目上都在');
    assert.equal('kind' in entry, true, 'kind 在两类条目上都在');
    assert.equal(entry.sessionType === entry.kind, false, 'sessionType 与 kind 不能是同一个值');
  }
  assert.equal(serial.sessionType, 'serial');
  assert.equal(['native', 'bridge', 'unknown'].includes(serial.kind), true, '串口 kind 仍是芯片分类');
  assert.equal(serial.kind, 'native');
  assert.equal(ssh.sessionType, 'ssh', 'SSH 对外叫 ssh，不是 registry 的 ssh-terminal');
  assert.equal(ssh.kind, 'unknown', 'SSH 没有芯片分类时是 unknown，不是会话种类');

  // 没有芯片分类的串口也必须是三值之一，不会退回成会话种类。
  const bare = new SerialLogService({ createSession: (options) => fakeSerialSession(options, 'connected') });
  await bare.open({ path: 'COM4', baudRate: 9600 });
  assert.equal(bare.listSessions({ scope: GLOBAL_SCOPE })[0].kind, 'unknown');
});

test('projection: name is never empty, serial entries get registry nameOf', async () => {
  const harness = projectionHarness();
  await openBoth(harness);

  // 串口 getInfo() 根本不返回 name（§3.1 读通路 v4-C），名字只能在服务侧合成。
  const [serial] = harness.service.listSessions({ scope: GLOBAL_SCOPE });
  assert.equal(serial.name, 'COM3 #1', '串口兜底名是 endpointBase #n，不是空串也不是路径以外的东西');
  assert.equal(harness.registry.nameOf(serial.id), 'COM3 #1', '兜底名落进了注册表，投影只是读它');

  // 注册表里有名字就原样用注册表的值，不重新派生。
  harness.registry.setName(serial.id, '车间流量计');
  assert.equal(harness.service.listSessions({ scope: GLOBAL_SCOPE })[0].name, '车间流量计');

  // 同一 endpointBase 再开一次：序号单调递增，投影里两份都非空且不重名。
  await harness.service.open({ path: 'COM3', baudRate: 115200, kind: 'native', scope: resolveScope({ level: 'project', projectKey: 'other' }) });
  const names = harness.service
    .listSessions({ scope: GLOBAL_SCOPE })
    .filter((entry) => entry.sessionType === 'serial')
    .map((entry) => entry.name);
  assert.deepEqual(names, ['车间流量计', 'COM3 #2']);
  assert.equal(names.every((name) => name.trim().length > 0), true);
});

test('projection: SSH fallback is endpointBase #n, the old user@host · id never appears', async () => {
  const harness = projectionHarness();
  const ssh = await harness.service.openSshTerminal({ host: '10.0.0.5', user: 'dev1', port: 22, scope: GLOBAL_SCOPE });
  const { id } = ssh.getInfo();
  const [entry] = harness.service.listSessions({ scope: GLOBAL_SCOPE });

  assert.equal(entry.name, `${SSH_ENDPOINT} #1`);
  assert.equal(harness.registry.nameOf(id), `${SSH_ENDPOINT} #1`, '兜底名存进注册表，不是每次现拼');

  const legacy = `dev1@10.0.0.5 · ${id}`;
  assert.equal(entry.name, `dev1@10.0.0.5:22 #1`, '兜底名是端点 + 序号');
  assert.equal(entry.label, 'dev1@10.0.0.5', 'label 是端点展示，不被兜底名污染');
  assert.equal(JSON.stringify(entry).includes(legacy), false, `整份投影里不许再出现 ${legacy}`);
  assert.equal(entry.name.includes(id), false, '兜底名不含会话 id');

  // n 按 (sessionType, endpointBase) 计数：同一端点第二次是 #2，且不回收。
  await harness.service.openSshTerminal({ host: '10.0.0.5', user: 'dev1', port: 22, scope: GLOBAL_SCOPE });
  assert.deepEqual(
    harness.service.listSessions({ scope: GLOBAL_SCOPE }).map((item) => item.name),
    [`${SSH_ENDPOINT} #1`, `${SSH_ENDPOINT} #2`],
  );

  // 打开方给了名字就原样用；空串等于没给，仍走兜底名。
  const named = await harness.service.openSshTerminal({ host: '10.0.0.5', user: 'dev1', port: 22, name: '生产机', scope: GLOBAL_SCOPE });
  await harness.service.openSshTerminal({ host: '10.0.0.5', user: 'dev1', port: 22, name: '   ', scope: GLOBAL_SCOPE });
  const tail = harness.service.listSessions({ scope: GLOBAL_SCOPE }).slice(-2).map((item) => item.name);
  assert.deepEqual(tail, ['生产机', `${SSH_ENDPOINT} #3`], '空串只表示没给，序号照该端点继续涨');
  assert.equal(harness.registry.nameOf(named.getInfo().id), '生产机');
});

test('projection: openedBy maps shell→panel→human, mcp→tool→agent, cli→cli→agent', async () => {
  // §3.8：打开时的 `client.kind`（shell/mcp/cli）先落成既有 channel，再经
  // `originForChannel` 得 `meta.origin`（落盘仍是它），出口才翻成 openedBy。
  const mappings = [
    { clientKind: 'shell', channel: 'panel', openedBy: 'human' },
    { clientKind: 'mcp', channel: 'tool', openedBy: 'agent' },
    { clientKind: 'cli', channel: 'cli', openedBy: 'agent' },
  ];
  const harness = projectionHarness();
  for (const [index, mapping] of mappings.entries()) {
    // 同一个通道对串口与 SSH 走同一条规则：两类条目都验一遍。
    await harness.service.open({ path: `COM${10 + index}`, baudRate: 115200, channel: mapping.channel });
    await harness.service.openSshTerminal({ host: 'h', user: 'u', port: 22, channel: mapping.channel });
  }

  const listed = harness.service.listSessions({ scope: GLOBAL_SCOPE });
  assert.deepEqual(
    listed.map((entry) => [entry.sessionType, entry.openedBy]),
    mappings.flatMap((mapping) => [['serial', mapping.openedBy], ['ssh', mapping.openedBy]]),
    'shell→panel→human、mcp→tool→agent、cli→cli→agent，串口与 SSH 一致',
  );
  assert.equal(listed.every((entry) => ['human', 'agent'].includes(entry.openedBy)), true);
  // 内部词 ai/human 不出现在出口；openedBy 不是第二份 origin 字段。
  assert.equal(listed.some((entry) => entry.openedBy === 'ai'), false, 'ai 只在出口翻译一次');
  assert.equal(listed.every((entry) => entry.origin === undefined), true, '落盘的 meta.origin 不进投影');
});

// ---------------------------------------------------------------------------
// U25 会话树（P1）：树只读 §3.1 的冻结投影。分组与排序用的字段必须是投影里本来就有的
// 那几个；壳算出来的只有 displayName / endpointLabel / nodeKey / branchKey 这些展示派生量。
// ---------------------------------------------------------------------------

/** §3.1 的 11 个冻结字段 + 端点字段；树不许要求其中之外的任何东西。 */
const TREE_INPUT_FIELDS = [...FROZEN_FIELDS, 'path', 'baudRate', 'host', 'port', 'user'];

function projectedSession(overrides = {}) {
  return {
    id: 'p1',
    sessionType: 'serial',
    name: 'COM3 #1',
    project: 'dsh-io-workbench',
    agent: 'Claude Code',
    openedBy: 'agent',
    openedAt: 2000,
    state: 'open',
    active: false,
    unread: true,
    presence: 'online',
    path: 'COM3',
    baudRate: 115200,
    ...overrides,
  };
}

test('tree: project/agent/session aggregation uses only frozen session fields', async () => {
  // 同一份数据用真主机服务的投影再走一遍：树在真投影上也一样分组（不只有手工构造的形状）。
  const harness = projectionHarness();
  await openBoth(harness);
  const hostListed = harness.service.listSessions({ scope: GLOBAL_SCOPE });
  // 真投影里没有 `project` 之外的任何分组信息（§3.3：agent 不是实体）。
  for (const entry of hostListed) {
    assert.deepEqual(Object.keys(entry).filter((key) => ['agents', 'agentNode', 'children'].includes(key)), []);
  }
  const hostTree = buildSessionTree(hostListed);
  // 未给项目 → 主机填 `uncategorized`：落在未分类，而不是冒出一个叫 uncategorized 的项目。
  const [serialProjection, sshProjection] = hostListed;
  assert.deepEqual(hostTree.projects, []);
  assert.deepEqual(
    hostTree.uncategorized.sessions.map((node) => node.id),
    [serialProjection.id, sshProjection.id].sort((left, right) => (
      (hostListed.find((entry) => entry.id === right)?.openedAt ?? 0) - (hostListed.find((entry) => entry.id === left)?.openedAt ?? 0)
    )),
    '未分类直接挂会话、按 openedAt 倒序',
  );
  for (const node of hostTree.uncategorized.sessions) {
    assert.equal(node.session.name.trim().length > 0, true, '真投影的 name 永不为空');
    assert.equal(node.displayName, node.session.name, '真投影的 name 原样显示，壳不拼兜底名');
  }

  const projected = [
    projectedSession({ id: 'a', project: 'dsh-io-workbench', agent: 'Claude Code', openedAt: 3000 }),
    projectedSession({ id: 'b', project: 'dsh-io-workbench', agent: 'Orca 机器人 · 刘照鑫', openedAt: 2000 }),
    projectedSession({ id: 'c', project: 'other-project', agent: 'Claude Code', openedAt: 1000 }),
    projectedSession({ id: 'd', sessionType: 'ssh', name: 'dev1@10.0.0.5:22 #1', project: 'dsh-io-workbench', agent: 'Claude Code', openedAt: 4000, path: '', host: '10.0.0.5', port: 22, user: 'dev1' }),
  ];
  const tree = buildSessionTree(projected);

  assert.deepEqual(tree.projects.map((node) => node.project), ['dsh-io-workbench', 'other-project']);
  const project = tree.projects[0];
  assert.deepEqual(project.agents.map((node) => node.agent), ['Claude Code', 'Orca 机器人 · 刘照鑫'], 'agent 层按 session.agent 聚合，没有第二份 agent 表');
  assert.deepEqual(project.agents[0].sessions.map((node) => node.id), ['d', 'a'], '同一 agent 名下按 openedAt 倒序');
  assert.equal(project.count, 3, '项目计数 = 名下会话数');

  // 树为每行算出的派生量全部是 §4.0.2 那张表的四项，没有第五项。
  for (const node of tree.flat) {
    const derived = Object.keys(node).filter((key) => ['displayName', 'endpointLabel', 'branchKey', 'nodeKey'].includes(key));
    if (node.type === 'session') {
      assert.deepEqual(derived.sort(), ['branchKey', 'displayName', 'endpointLabel', 'nodeKey']);
      assert.deepEqual(Object.keys(node).filter((key) => TREE_INPUT_FIELDS.includes(key)), [], '会话行不复制冻结字段，只引用原始投影');
      for (const field of ['active', 'unread', 'state', 'name']) {
        assert.equal(node[field], node.session[field], `${field} 是投影的原值，不是壳算的`);
      }
    } else {
      assert.deepEqual(derived.sort(), ['nodeKey'], '项目 / agent 行只有 nodeKey');
    }
  }

  // 分组只用了 project / agent / openedAt / active / unread / state / sessionType 与端点字段：
  // 改掉任何别的键都不影响树的形状。
  const untouched = projected.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => TREE_INPUT_FIELDS.includes(key))));
  assert.equal(Object.keys(untouched[0]).every((key) => TREE_INPUT_FIELDS.includes(key)), true);
  assert.deepEqual(
    buildSessionTree(untouched).projects.map((node) => node.project),
    tree.projects.map((node) => node.project),
    '只留冻结字段与端点字段，树形状不变',
  );
});

test('tree: uncategorized is always last and has no agent level', () => {
  const projected = [
    projectedSession({ id: 'u1', project: '', agent: 'Claude Code', openedAt: 9000 }),
    projectedSession({ id: 'p1', project: 'zeta', agent: 'Claude Code', openedAt: 100 }),
    projectedSession({ id: 'u2', project: null, agent: '', openedAt: 8000 }),
    projectedSession({ id: 'p2', project: 'alpha', agent: 'Agent B', openedAt: 5000 }),
  ];
  const tree = buildSessionTree(projected);

  // 顶层 = 项目（最近活动倒序）+ 未分类（固定末位，即便它最新）。
  assert.deepEqual(tree.projects.map((node) => node.project), ['alpha', 'zeta']);
  // 行序的最后一条是未分类行或它的会话行（未分类常展开）。
  assert.equal(tree.flat.at(-1).project, UNCATEGORIZED_PROJECT_KEY);
  assert.equal(tree.flat.find((node) => node.type === 'uncategorized').nodeKey, 'p:uncategorized', '未分类的 nodeKey 走项目格式、落在专用键上');

  // 未分类直接挂会话：没有 agent 节点，agent 名只作为行上的字段。
  const uncategorized = tree.uncategorized;
  assert.equal('agents' in uncategorized, false);
  assert.deepEqual(uncategorized.sessions.map((node) => node.id), ['u1', 'u2'], '按 openedAt 倒序');
  assert.equal(uncategorized.sessions[0].agent, 'Claude Code');
  assert.equal(uncategorized.sessions[1].agent, '', '投影里 agent 是 null / 空串时不编造一个 agent 层');
  assert.equal(uncategorized.project, UNCATEGORIZED_PROJECT_KEY);
  assert.equal(uncategorized.count, 2);

  // 未分类永远存在、永远末位（UI §1.6），空时也一样。
  const noUncategorized = buildSessionTree([projectedSession({ id: 'p1', project: 'alpha' })]);
  assert.deepEqual(noUncategorized.projects.map((node) => node.project), ['alpha']);
  // 验收：未分组只在有会话时出现在可见行序里；模型里仍保留这一行。
  assert.equal(noUncategorized.flat.some((node) => node.type === 'uncategorized'), false, '未分组空时不画');
  assert.equal(noUncategorized.uncategorized.empty, true);

  // 项目的空白名同样落未分类（契约：空 project = 未分类），不会冒出一个叫 "" 的项目。
  const blank = buildSessionTree([projectedSession({ id: 'x', project: '   ' })]);
  assert.deepEqual(blank.projects, []);
  assert.equal(blank.uncategorized.sessions.length, 1);
});

test('没有活动会话时，快照顶层就是空视图', async () => {
  const booted = await prepare(boot({
    router: makeRouter({ 'serialLog/session/list': { ok: true, value: { sessions: [] } } }),
  }));
  const snapshot = booted.logModel.getSnapshot();
  assert.equal(snapshot.sessions.length, 0);
  // 空态也必须是整份视图，而不是少了字段的近似物。
  const viewKeys = Object.keys(EMPTY_SESSION_VIEW);
  assert.deepEqual(
    Object.keys(snapshot).filter(key => viewKeys.includes(key)).sort(),
    [...viewKeys].sort(),
    '空快照要展开空视图的全部字段',
  );
  // 快照来自 bundle 内部的空视图，与上面测试直接 import 的源码模块不是同一个
  // realm；这里核对「空快照的会话字段互相是同一个对象」，即确实从一份空视图展开。
  assert.equal(snapshot.lines, snapshot.visibleLines);
  assert.equal(snapshot.levelFilter, snapshot.lines);
  assert.equal(snapshot.selectedLineIds, snapshot.lines);
  assert.equal(snapshot.lineCount, 0);
  assert.equal(snapshot.state, 'idle');
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.external, false);
  assert.equal('levels' in snapshot, false);
  assert.equal('externalSessionAttached' in snapshot, false);
});
