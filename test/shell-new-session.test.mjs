import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES } from '../host/protocol.js';
import {
  DEFAULT_NEW_SESSION_FORM,
  NEW_SESSION_ACTION,
  NEW_SESSION_OPEN_HINT_MS,
  NEW_SESSION_TEXT,
  branchOptionsOf,
  commitNewSession,
  createNewSessionController,
  deviceConnectForm,
  renderNewSessionSheet,
  selectedBranchOf,
  validateNewSession,
} from '../client-src/ui/new-session.js';

/**
 * U26 P3 新建会话。这份用例守的是**契约**，不是像素：
 *
 * - 提交给主机的 `params` 必须与 §4.4 C `serial.open` / §4.4 D `ssh.open` 的参数表逐字一致
 *   ——`project`/`agent` 不是参数（K3：它们来自令牌），漏一个或塞一个都算错；
 * - `name` 留空 = 字段整体省略（§3.5/§4.4 C：空串只表示"没给"，主机据此填兜底名）；
 * - 失败时弹层不关，错误按 `code · message` 原文呈现（UI §4.4 状态「提交失败」）；
 * - 15s 只是"仍在打开…"提示，绝不判失败（UI §9.2）。
 */

const PROJECT = 'dsh-io-workbench';
const AGENT = 'Claude Code';
/** 动作名只许住在 `host/protocol.js`（G4）：用例从这里取，不抄字面量。 */
const SERIAL_OPEN = ACTION_NAMES.SERIAL.find((name) => name.endsWith('.open'));
const SSH_OPEN = ACTION_NAMES.SSH.find((name) => name.endsWith('.open'));

function projection(overrides = {}) {
  return {
    id: 's1',
    sessionType: 'serial',
    name: 'COM3 #1',
    project: PROJECT,
    agent: AGENT,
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

function ports(...paths) {
  return paths.map((portPath) => ({
    path: portPath,
    name: portPath,
    stableId: portPath,
    kind: 'native',
    manufacturer: 'CH340',
  }));
}

/** 一份"校验能过"的串口表单：锚点用，各用例只改自己关心的那几个字段。 */
function serialForm(overrides = {}) {
  return {
    ...DEFAULT_NEW_SESSION_FORM,
    type: 'serial',
    project: PROJECT,
    agent: AGENT,
    path: 'COM3',
    baudRate: 115200,
    ...overrides,
  };
}

function sshForm(overrides = {}) {
  return {
    ...DEFAULT_NEW_SESSION_FORM,
    type: 'ssh',
    project: PROJECT,
    agent: AGENT,
    host: 'buildbox.example',
    port: '2222',
    user: 'dev1',
    authMode: 'external',
    identityFile: '~/.ssh/id_ed25519',
    ...overrides,
  };
}

/** 假接缝：记下每一条 rpc，回执由用例给。 */
function fakeConnection(answers = []) {
  const calls = [];
  return {
    calls,
    async rpc(action, params) {
      calls.push({ action, params });
      const next = answers.length > 0 ? answers.shift() : { ok: true, value: { session: projection() } };
      return typeof next === 'function' ? next(params) : next;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. 参数必须与冻结契约逐字一致
// ---------------------------------------------------------------------------

test('new: serial and ssh bodies match serial.open / ssh.open params exactly', async () => {
  // §4.4 C：serial.open 的可选集；§4.4 D：ssh.open 的全部字段。
  const SERIAL_KEYS = new Set([
    'path', 'baudRate', 'dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr',
    'stableId', 'presencePolicy', 'absenceTimeoutMs', 'autoReconnect', 'maxLines', 'maxBytes',
    'name',
  ]);
  const SSH_KEYS = new Set(['host', 'port', 'user', 'identityFile', 'password', 'profileId', 'managedKey', 'name']);

  const serialConnection = fakeConnection();
  const serialOk = await commitNewSession(serialConnection, serialForm({ name: '温控板' }), { ports: ports('COM3') });
  assert.equal(serialOk.ok, true);
  assert.equal(serialConnection.calls.length, 1);
  assert.equal(serialConnection.calls[0].action, SERIAL_OPEN);
  const serialParams = serialConnection.calls[0].params;
  for (const key of Object.keys(serialParams)) {
    assert.ok(SERIAL_KEYS.has(key), `serial.open must not carry "${key}" (§4.4 C)`);
  }
  assert.equal(serialParams.path, 'COM3');
  assert.equal(serialParams.baudRate, 115200);
  assert.equal(serialParams.name, '温控板');
  // K3：项目与 agent 来自令牌，进了参数主机就判越权。
  assert.equal('project' in serialParams, false);
  assert.equal('agent' in serialParams, false);
  // 动作名只在 host/protocol.js 的族表里，这里必须等于冻结契约的那一个。
  assert.equal(NEW_SESSION_ACTION.serial, SERIAL_OPEN);
  assert.equal(NEW_SESSION_ACTION.ssh, SSH_OPEN);

  const sshConnection = fakeConnection();
  const sshOk = await commitNewSession(sshConnection, sshForm({ name: '构建机' }), { profiles: [] });
  assert.equal(sshOk.ok, true);
  const sshParams = sshConnection.calls[0].params;
  assert.equal(sshConnection.calls[0].action, SSH_OPEN);
  for (const key of Object.keys(sshParams)) {
    assert.ok(SSH_KEYS.has(key), `ssh.open must not carry "${key}" (§4.4 D)`);
  }
  assert.equal(sshParams.host, 'buildbox.example');
  assert.equal(sshParams.port, 2222);
  assert.equal(sshParams.user, 'dev1');
  assert.equal(sshParams.name, '构建机');
  assert.equal('project' in sshParams, false);
  assert.equal('agent' in sshParams, false);
  assert.equal('password' in sshParams, false, 'an empty password is not sent');
});

// ---------------------------------------------------------------------------
// 2. name 留空 = 字段整体省略
// ---------------------------------------------------------------------------

test('new: name empty means the field is omitted so the host assigns the fallback', async () => {
  for (const blank of ['', '   ', '\t\n ', null, undefined]) {
    const connection = fakeConnection();
    await commitNewSession(connection, serialForm({ name: blank }), { ports: ports('COM3') });
    assert.equal('name' in connection.calls[0].params, false, `serial name ${JSON.stringify(blank)} must be omitted`);
  }
  const trimmed = fakeConnection();
  await commitNewSession(trimmed, serialForm({ name: '  温控板  \u0000\r\n' }), { ports: ports('COM3') });
  assert.equal(trimmed.calls[0].params.name, '温控板', 'a non-empty name is trimmed and stripped of control characters');

  // 40 字符是上限（§4.4 C），41 就是校验失败，不发请求。
  const tooLong = fakeConnection();
  const rejected = await commitNewSession(tooLong, serialForm({ name: 'x'.repeat(41) }), { ports: ports('COM3') });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'validation');
  assert.equal(tooLong.calls.length, 0);

  // ssh.open 同一条规则。
  const ssh = fakeConnection();
  await commitNewSession(ssh, sshForm({ name: '' }), { profiles: [] });
  assert.equal('name' in ssh.calls[0].params, false);
});

// ---------------------------------------------------------------------------
// 3. 失败不关弹层，显示 code · message
// ---------------------------------------------------------------------------

test('new: failure keeps the sheet open and shows code · message', async () => {
  const connection = fakeConnection([
    { ok: false, error: { code: 'port/busy', message: 'COM3 被其它程序占用' } },
  ]);
  const model = createNewSessionController(connection);
  model.open({ tree: [projection()] });
  model.setType('serial');
  model.setField('path', 'COM3');
  assert.equal(model.getSnapshot().open, true);

  const result = await model.submit({ ports: ports('COM3') });
  assert.equal(result.ok, false);
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.open, true, 'a rejected open must not close the sheet (UI §4.4 提交失败)');
  assert.equal(snapshot.submitting, false);
  assert.equal(snapshot.error.code, 'port/busy');
  // 错误照 §6.1 第 4 条原样附加，不改写、不翻译。
  assert.equal(snapshot.errorLine, 'port/busy · COM3 被其它程序占用');

  // 弹层顶部错误条画的是同一行。
  const tree = renderNewSessionSheet(snapshot, { ports: ports('COM3') });
  const banner = findNode(tree, (node) => node.props?.['data-sh-new-error'] === 'true');
  assert.ok(banner, 'the sheet shows an error banner');
  assert.match(textOf(banner), /port\/busy · COM3 被其它程序占用/);

  // 失败后字段解禁，两种类型卡仍在（可以改字段、重试）。
  const typeCards = findAllNodes(tree, (node) => node.props?.['data-sh-new-type'] !== undefined);
  assert.equal(typeCards.length, 2, 'both type cards stay rendered');
});

// ---------------------------------------------------------------------------
// 4. 设备区「连接」= 未分类 + openedBy human
// ---------------------------------------------------------------------------

test('new: device connect inherits uncategorized and openedBy human', () => {
  const deviceForm = deviceConnectForm({ portPath: 'COM4' }, { baudRate: 57600, path: 'COM3' });
  // 设备区不借枝：项目与 agent 为空 → 会话落未分类（UI §1.5 / §4.14）。
  assert.equal(deviceForm.project, '');
  assert.equal(deviceForm.agent, '');
  assert.equal(deviceForm.openedBy, 'human');
  assert.equal(deviceForm.type, 'serial');
  assert.equal(deviceForm.path, 'COM4');

  const model = createNewSessionController(fakeConnection());
  const opened = model.openDevice({ portPath: 'COM4' }, { path: 'COM3' });
  assert.equal(opened.entry.project, NEW_SESSION_TEXT.uncategorized, 'the optimistic row lands in 未分类');
  assert.equal(opened.entry.agent, '');
  assert.equal(opened.entry.openedBy, 'human');
  assert.equal(opened.entry.state, 'opening');
  assert.equal(opened.entry.sessionType, 'serial');
  assert.equal(model.getSnapshot().optimistic.length, 1, 'the optimistic row is recorded for the tree');

  // 借枝的分支选项里，未分类就是"不借枝"那一项（末位）。
  const options = branchOptionsOf([projection()]);
  assert.equal(options[options.length - 1].uncategorized, true);
  assert.equal(options[options.length - 1].project, '');
});

// ---------------------------------------------------------------------------
// 5. 15s 只是提示，绝不判失败
// ---------------------------------------------------------------------------

test('new: 15s is a hint only and never marks the open as failed', () => {
  const timers = [];
  const model = createNewSessionController(fakeConnection(), {
    setTimeout: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      if (timer !== null && typeof timer === 'object') timer.cleared = true;
    },
  });
  const opened = model.openDevice({ portPath: 'COM4' }, {});
  assert.equal(NEW_SESSION_OPEN_HINT_MS, 15000);
  assert.equal(timers.length, 1, 'one 15s timer is armed per open');
  assert.equal(timers[0].ms, NEW_SESSION_OPEN_HINT_MS);

  for (const timer of timers) if (!timer.cleared) timer.fn();
  const snapshot = model.getSnapshot();
  const entry = snapshot.optimistic.find((row) => row.opId === opened.entry.opId);
  assert.ok(entry, 'the optimistic row is still there after 15s');
  assert.equal(entry.state, 'opening', '15s never turns the row into an error');
  assert.equal(entry.hint, NEW_SESSION_TEXT.openingNote);
  assert.equal(entry.failed, false);

  // 再走多久也一样：提示可以重复，状态不变错。
  for (const timer of timers) if (!timer.cleared) timer.fn();
  const later = model.getSnapshot().optimistic.find((row) => row.opId === opened.entry.opId);
  assert.equal(later.state, 'opening');
  assert.equal(later.failed, false);

  // 真正失败只有一种来源：回执 state=error（§9.3 对账，不是计时器）。
  model.markReply(opened.entry.opId, { state: 'error', code: 'port/busy', message: '被占用' });
  const failed = model.getSnapshot().optimistic.find((row) => row.opId === opened.entry.opId);
  assert.equal(failed.state, 'error');
  assert.equal(failed.failed, true);
  assert.equal(failed.reason, 'port/busy · 被占用');
});

// ---------------------------------------------------------------------------
// 追加：分支下拉、无分支、校验、类型切换
// ---------------------------------------------------------------------------

test('new: a borrow target is normalised, never a host parameter', async () => {
  const tree = [
    projection(),
    projection({ id: 's2', agent: 'Codex', openedAt: 900 }),
    projection({ id: 'u1', project: '', agent: '', name: 'COM9 #1' }),
  ];
  const options = branchOptionsOf(tree);
  // 未分类是末位且只有一条（会话自己已落在未分类时不再多画一项）。
  assert.equal(options.filter((option) => option.uncategorized).length, 1);
  assert.equal(options[options.length - 1].uncategorized, true);
  assert.deepEqual(options.slice(0, -1).map((option) => `${option.project}／${option.agent}`), [
    `${PROJECT}／${AGENT}`,
    `${PROJECT}／Codex`,
  ]);

  const connection = fakeConnection();
  const chosen = createNewSessionController(connection);
  chosen.open({ tree, preselect: `${PROJECT}／Codex` });
  assert.equal(chosen.getSnapshot().form.agent, 'Codex');
  assert.equal(chosen.getSnapshot().form.project, PROJECT);
  // 不指定时默认取树当前选区：选中 Codex 分支下的会话 → 默认借 Codex。
  const bySelection = createNewSessionController(connection);
  bySelection.open({ tree, selection: { project: PROJECT, agent: 'Codex' } });
  assert.equal(bySelection.getSnapshot().form.agent, 'Codex');
  // 借枝只决定落哪；它不进参数（§4.4 C：`project`/`agent` 不是参数）。
  chosen.setType('serial');
  chosen.setField('path', 'COM3');
  await chosen.submit({ ports: ports('COM3') });
  assert.equal('project' in connection.calls[0].params, false);
  assert.equal('agent' in connection.calls[0].params, false);

  chosen.setBranch('');
  assert.equal(chosen.getSnapshot().form.project, '', 'the uncategorized option clears both fields');
  assert.equal(chosen.getSnapshot().form.agent, '');
});

test('new: the panel borrows the tree-active session as the default branch (UI §1.5)', () => {
  const sessions = [
    projection({ id: 's1', active: false }),
    projection({ id: 's2', agent: 'Codex', active: true, openedAt: 900 }),
    projection({ id: 'u1', project: '', agent: '', name: 'COM9 #1' }),
  ];
  assert.deepEqual(selectedBranchOf(sessions), { project: PROJECT, agent: 'Codex' });
  const model = createNewSessionController(fakeConnection());
  model.open({ tree: sessions, selection: selectedBranchOf(sessions) });
  assert.equal(model.getSnapshot().form.project, PROJECT);
  assert.equal(model.getSnapshot().form.agent, 'Codex');
  // 没有选中会话（或 active 不是 true）→ 不传选区 → 退到未分类。
  assert.equal(selectedBranchOf([projection({ active: 'true' })]), null);
  assert.equal(selectedBranchOf([]), null);
  assert.equal(selectedBranchOf(null), null);
});

test('new: no branches leaves only uncategorized, without an explanatory hint', () => {
  const options = branchOptionsOf([]);
  assert.equal(options.length, 1);
  assert.equal(options[0].uncategorized, true);
  const model = createNewSessionController(fakeConnection());
  model.open({ tree: [] });
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.form.project, '');
  assert.equal(snapshot.form.agent, '');
  assert.deepEqual(snapshot.branches, options);
  const tree = renderNewSessionSheet(snapshot, { ports: [] });
  const hint = findNode(tree, (node) => node.props?.['data-sh-new-branch-hint'] === 'true');
  assert.equal(hint, null, 'UI 即表达：没有分支时不再附解释句');
});

test('new: validation failure does not submit', async () => {
  const connection = fakeConnection();
  const model = createNewSessionController(connection);
  model.open({ tree: [projection()] });
  model.setType('serial');
  // 端口为空：§4.4 的失败文案「请选择端口」。
  const rejected = await model.submit({ ports: ports('COM3') });
  assert.equal(rejected.ok, false);
  assert.equal(connection.calls.length, 0, 'an invalid form never reaches the host');
  assert.equal(model.getSnapshot().fields.path, NEW_SESSION_TEXT.errors.port);

  const sshInvalid = validateNewSession(sshForm({ host: '', user: '' }), { profiles: [] });
  assert.equal(sshInvalid.ok, false);
  assert.equal(sshInvalid.fields.host, NEW_SESSION_TEXT.errors.host);
  assert.equal(sshInvalid.fields.user, NEW_SESSION_TEXT.errors.user);
  const badPort = validateNewSession(sshForm({ port: '70000' }), { profiles: [] });
  assert.equal(badPort.fields.port, NEW_SESSION_TEXT.errors.portNumber);
  // 间歇设备必须给稳定 ID（§4.4 在线策略那一行）。
  const intermittent = validateNewSession(serialForm({ presencePolicy: 'intermittent', stableId: '' }), { ports: ports('COM3') });
  assert.equal(intermittent.fields.stableId, NEW_SESSION_TEXT.errors.stableId);
});

test('new: type cards keep their own field values', () => {
  const model = createNewSessionController(fakeConnection());
  model.open({ tree: [projection()] });
  model.setType('serial');
  model.setField('path', 'COM3');
  model.setField('baudRate', '57600');
  model.setField('name', '温控板');
  model.setType('ssh');
  assert.notEqual(model.getSnapshot().form.baudRate, '57600', 'the serial draft does not leak into the ssh form');
  model.setField('host', 'buildbox.example');
  model.setField('user', 'dev1');
  assert.equal(model.getSnapshot().form.host, 'buildbox.example');
  model.setType('serial');
  const form = model.getSnapshot().form;
  assert.equal(form.path, 'COM3', 'switching type keeps what each side already had');
  assert.equal(form.baudRate, '57600');
  assert.equal(form.name, '温控板');
  // 两个表单各自的草稿互不串。
  assert.equal(model.getSnapshot().drafts.ssh.host, 'buildbox.example');
});

// ---------------------------------------------------------------------------
// U33 收口（U26 评审遗留）：高级折叠项、opId 唯一、缺席超时文案、元组预选
// ---------------------------------------------------------------------------

test('new: toggleAdvanced really opens the six advanced serial fields (U26 L1)', () => {
  const model = createNewSessionController(fakeConnection());
  model.open({ tree: [projection()] });
  model.setType('serial');
  // 初始收起：数据位不可见。
  let tree = renderNewSessionSheet(model.getSnapshot(), { h, ports: ports('COM3') });
  assert.equal(findNode(tree, (node) => node.props?.['data-sh-new-field'] === 'dataBits'), null, '高级项默认折叠');
  assert.equal(model.getSnapshot().advanced, false);

  // 开关真的翻快照，渲染跟着出高级项。
  model.toggleAdvanced();
  assert.equal(model.getSnapshot().advanced, true);
  tree = renderNewSessionSheet(model.getSnapshot(), { h, ports: ports('COM3') });
  const advancedKeys = ['dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr'];
  for (const key of advancedKeys) {
    assert.ok(findNode(tree, (node) => node.props?.['data-sh-new-field'] === key), `高级项 ${key} 展开后可见`);
  }
  // 展开标记同步给无障碍。
  const toggle = findNode(tree, (node) => node.props?.['data-sh-new-action'] === 'toggle-advanced');
  assert.equal(toggle.props['aria-expanded'], 'true');

  // 再关回去；每次打开弹层也回到收起。
  model.toggleAdvanced();
  assert.equal(model.getSnapshot().advanced, false);
  model.toggleAdvanced();
  model.open({ tree: [projection()] });
  assert.equal(model.getSnapshot().advanced, false, '重新打开弹层高级项回到收起');
});

test('new: two opens of the same endpoint get distinct opIds (U26 L2)', async () => {
  const model = createNewSessionController(fakeConnection());
  model.open({ tree: [projection()] });
  model.setType('serial');
  model.setField('path', 'COM3');
  const first = await model.submit({ ports: ports('COM3') });
  assert.equal(first.ok, true);
  // 第一次成功后弹层关了；第二次是重新打开后的又一轮新建——opId 不许复用
  //（watch/markReply 都按它定位乐观行）。
  model.open({ tree: [projection()] });
  model.setType('serial');
  model.setField('path', 'COM3');
  const second = await model.submit({ ports: ports('COM3') });
  assert.equal(second.ok, true);
  assert.notEqual(second.entry.opId, first.entry.opId, '同一端点两次新建的 opId 互不相同');
  assert.equal(model.getSnapshot().optimistic.length, 2, '两条乐观行都在');
});

test('new: the absence timeout error has its own copy (U26 L4)', () => {
  // 缺席超时给的不是稳定 ID 那句「间歇设备必须填写稳定 ID」。
  const broken = validateNewSession(serialForm({ presencePolicy: 'intermittent', stableId: 'usb-1', absenceTimeoutMs: 'not-a-number' }), { ports: ports('COM3') });
  assert.equal(broken.ok, false);
  assert.equal(broken.fields.absenceTimeoutMs, NEW_SESSION_TEXT.errors.absenceTimeoutMs);
  assert.notEqual(broken.fields.absenceTimeoutMs, NEW_SESSION_TEXT.errors.stableId, '不再错用稳定 ID 文案');
  // 合法值（下拉档位）不报。
  const fine = validateNewSession(serialForm({ presencePolicy: 'intermittent', stableId: 'usb-1', absenceTimeoutMs: 600000 }), { ports: ports('COM3') });
  assert.equal(fine.fields.absenceTimeoutMs, undefined);
});

test('new: a {project, agent} tuple preselects the branch even when names contain ／ (U26 L5.2)', () => {
  const tree = [
    projection({ project: 'a／b', agent: 'c／d', id: 'slash', name: 'COM7 #1' }),
  ];
  // 旧的字符串写法：`replace('／', '/')` 只换第一个斜杠，全串半角的调用方失配
  // 回落未分类——这就是 L5.2。
  const byString = createNewSessionController(fakeConnection());
  byString.open({ tree, preselect: 'a/b/c/d' });
  assert.equal(byString.getSnapshot().form.project, '', '字符串写法失配回落未分类（旧行为）');
  // 元组写法：按 {project, agent} 精确匹配，不再拼/拆分隔符。
  const byTuple = createNewSessionController(fakeConnection());
  byTuple.open({ tree, preselect: { project: 'a／b', agent: 'c／d' } });
  assert.equal(byTuple.getSnapshot().form.project, 'a／b');
  assert.equal(byTuple.getSnapshot().form.agent, 'c／d');
});

// ---------------------------------------------------------------------------
// 渲染：元素字面量当数据读（不碰 DOM）
// ---------------------------------------------------------------------------

function h(type, props, ...children) {
  return { type, props: { ...(props ?? {}), children: children.flat(Infinity) } };
}

test('new: the sheet renders through the injected element factory', () => {
  const model = createNewSessionController(fakeConnection());
  model.open({ tree: [projection()] });
  const tree = renderNewSessionSheet(model.getSnapshot(), { h, ports: ports('COM3') });
  assert.equal(tree.type, 'div');
  assert.equal(tree.props['data-sh-new-sheet'], 'true');
  const create = findNode(tree, (node) => node.props?.['data-sh-new-action'] === 'create');
  assert.ok(create, 'the sheet has a 创建 button');
  assert.equal(create.props.disabled, true, '创建 stays disabled until a type is chosen');
});

function findAllNodes(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAllNodes(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  findAllNodes(node.props?.children ?? [], predicate, out);
  return out;
}

function findNode(node, predicate) {
  return findAllNodes(node, predicate)[0] ?? null;
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf(node.props?.children ?? []);
  return '';
}
