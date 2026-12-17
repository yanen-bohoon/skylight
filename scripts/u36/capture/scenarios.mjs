/**
 * 截图剧本：§10 的 S01–S48 每个状态一行 + P12 双路径。
 *
 * 一个场景 = 一份会话投影基线 + 一份动作剧本 + 一串驱动步骤。步骤只做真人会做的事
 * （点这个按钮、敲这个键、等这个状态），或在真主机做不到时换一份主机的回答
 * （"崩溃" = 主机不再回 `host.status`；"退出超时" = `host.shutdown` 永远不回）。
 *
 * `needs` 说明这一行的证据来源，截图记录据此逐条写清：
 *   - `scripted`：主机替身按剧本回答（真窗口、真组件、真渲染、真 Electron）；
 *   - `live`：真主机（`app/main.mjs`），只演它自己会演的那些；
 *   - `none`：本轮**无法产生**（真设备 / 真 SSH 服务器等），记录里给原因与替代证据。
 */

/** 会话投影的公共形状（§3.5）：字段齐全，缺字段的投影比多字段的更危险。 */
const session = (overrides) => ({
  id: 's1',
  sessionType: 'serial',
  kind: 'native',
  name: 'COM3 #1',
  project: 'dsh-io-workbench',
  projectKey: 'dsh-io-workbench',
  agent: 'Claude Code',
  openedBy: 'human',
  openedAt: 1_000,
  // U36 K3：宿主投影的公共态是 open（§3.5）；P6 的剪断范围只认 opening/open/closing。
  state: 'open',
  active: false,
  unread: false,
  path: 'COM3',
  baudRate: 115200,
  ...overrides,
});

/** 一屏正常的树：两个项目、三个 agent、五条会话 + 未分类一条。 */
const NORMAL = [
  session({ id: 's1', name: '烧录-温控板', agent: 'Claude Code', openedAt: 5_000, active: true }),
  session({ id: 's2', name: '抓日志', agent: 'Claude Code', path: 'COM4', openedAt: 4_000 }),
  session({ id: 's3', name: 'dev1', sessionType: 'ssh', transport: 'ssh', terminal: true, cols: 100, rows: 30, user: 'dev', host: 'dev1.local', port: 22, path: '', baudRate: 0, agent: 'Orca 机器人', openedAt: 3_000 }),
  session({ id: 's4', name: '采集', project: 'm2m-web-agent', projectKey: 'm2m-web-agent', agent: 'Codex', path: 'COM7', openedAt: 2_000, unread: true }),
  session({ id: 's5', name: '人工临时', project: '', projectKey: '', agent: '', openedBy: 'human', path: 'COM5', openedAt: 1_500 }),
];

/** 只有未分类一条的树（S10「分支空」需要树里没有别的项目分支）。 */
const UNCAT_ONLY = [
  session({ id: 's5', name: '人工临时', project: '', projectKey: '', agent: '', openedBy: 'human', path: 'COM5', openedAt: 1_500, active: true }),
];

/** 有会话但一条都没选中（S16 P2 未选中）。 */
const NO_ACTIVE = NORMAL.map((row) => ({ ...row, active: false }));

/**
 * P6 的剪断清单（S35）：一行 agent 在用（openedBy=agent 且 open），一行烧录中
 * （serial + flashing）。两枚徽标与 warning 条都需要这两种行。
 */
const CUT_LIST = NORMAL.map((row) => {
  if (row.id === 's1') return { ...row, openedBy: 'agent', agent: 'Orca 机器人' };
  if (row.id === 's2') return { ...row, flashing: true };
  return row;
});

/** S35 的三处列表来源都换成 CUT_LIST（树/会话页/P6 的 refresh 各读一处）。 */
const cutScript = () => baseScript({
  'sessions.list': () => ok({ sessions: CUT_LIST, projectKey: 'dsh-io-workbench' }),
  'serialLog/session/list': () => ok({ sessions: CUT_LIST, projectKey: 'dsh-io-workbench' }),
  'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: CUT_LIST }),
});

/** S23 的烧录中投影：Host 的 serial 会话状态就是 flashing（`serial-session.js`）。 */
const FLASHING = NORMAL.map((row) => (row.id === 's1' ? { ...row, state: 'flashing' } : row));

/** 端口目录（`ports.list`）：设备区与 P3 的端口下拉都读它。 */
const PORTS = [
  { path: 'COM3', name: 'CP2102 USB to UART Bridge', manufacturer: 'Silicon Labs', stableId: 'USB\\VID_10C4&PID_EA60\\0001', kind: 'bridge', chip: 'CP210x', inUse: true },
  { path: 'COM4', name: 'USB-SERIAL CH340', manufacturer: 'wch.cn', stableId: 'USB\\VID_1A86&PID_7523\\0002', kind: 'bridge', chip: 'CH340', inUse: false },
  { path: 'COM5', name: 'USB-SERIAL CH340', manufacturer: 'wch.cn', stableId: 'USB\\VID_1A86&PID_7523\\0003', kind: 'bridge', chip: 'CH340', inUse: false },
];

const ok = (value = {}) => ({ ok: true, value });

/** 串口会话的一条日志行（`snapshot`/`data` 帧的 `lines` 元素，§4.5 数据面）。 */
const line = (source, text, at = Date.now()) => ({ text, hostTime: at, source });

/** SSH 终端会话（`sessionType:'ssh'` + `terminal:true`）的首帧：`ready` + `screen`（§4.5 数据面）。 */
const sshReady = (row, extra = {}) => ({
  type: 'ready',
  session: { ...row, title: 'dev@dev1', input: { owner: 'agent', waiting: [], active: { operation: 'ssh_exec' } } },
  cols: 100,
  rows: 30,
  term: 'xterm-256color',
  blocked: [
    { text: 'rm -rf /', rule: { title: 'A 类：破坏性命令' }, at: Date.now() - 4_000 },
    { text: 'reboot', rule: { title: 'B 类：重启主机' }, at: Date.now() - 2_000 },
  ],
  ...extra,
});

/** 一屏 xterm 的序列化快照（`xterm` 格式；驱动把它原样交给真 xterm 回放）。 */
const SSH_SCREEN = [
  '$ uptime',
  ' 14:32:01 up 3 days,  2:11,  1 user,  load average: 0.08, 0.11, 0.09',
  '$ ls /srv',
  'app  logs  releases  shared',
  '$ tail -f /srv/logs/app.log',
  '[14:32:05] INFO  listening on :8080',
  '[14:32:07] WARN  slow upstream 812ms',
  '[14:32:09] INFO  healthz ok',
  '',
].join('\r\n');

const sshScreen = () => ({
  type: 'screen',
  snapshot: SSH_SCREEN,
  snapshotFormat: 'xterm',
  cols: 100,
  rows: 30,
  cursor: { x: 0, y: 8 },
  altScreen: false,
  title: 'dev@dev1',
  state: 'connected',
});

/** 一屏正常日志：AI 紫、人工琥珀、设备绿、烧录黄都要有（S18 看来源色）。 */
const LOG_LINES = [
  line('agent', '[AI] 读取温度…'),
  line('rx', 'temp=23.5 hum=41 pressure=1013.25hPa'),
  line('human', '[人工] AT+RESET'),
  line('rx', 'ready.'),
  line('flash', '[flash] writing 0x0000… 100%'),
  line('agent', '[AI] 已确认，等待下一次心跳'),
];

/** 一帧流快照（`serialLog/stream` 的首帧形状：`type:'snapshot'`）。 */
const streamSnapshot = (sessionRow, lines = LOG_LINES, extra = {}) => ({
  type: 'snapshot',
  session: sessionRow,
  lines,
  streamSeq: 1,
  streamLines: lines.length,
  droppedLines: 0,
  archivedLines: 0,
  ...extra,
});

/**
 * 默认剧本：主机看起来完全正常。
 *
 * `streams` 是每会话一条数据面的首帧（§4.8「每会话一条私有快通道」）。真主机在客户端
 * 订阅时先发快照，这里照发——P2 的画面（日志墙、来源色、动作行）全靠这一帧。
 */
const baseScript = (overrides = {}) => ({
  'ports.list': () => ok({ ports: PORTS }),
  // 会话列表 / 当前会话：旧插件模型（P2 侧栏）与树两条路都留着，键名取冻结动作表里的。
  'sessions.list': () => ok({ sessions: NORMAL, projectKey: 'dsh-io-workbench' }),
  'serialLog/session/list': () => ok({ sessions: NORMAL, projectKey: 'dsh-io-workbench' }),
  'serialLog/session/current': () => ok({ session: null, projectKey: 'dsh-io-workbench' }),
  'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: NORMAL }),
  'ssh.profiles.list': () => ok({ profiles: [] }),
  'ssh.guard.get': () => ok({
    guard: {
      enabled: { A: true, B: true, C: false, custom: false },
      counts: { A: 12, B: 3, C: 0, custom: 1 },
      rules: [
        { class: 'A', pattern: 'rm -rf /' },
        { class: 'A', pattern: 'mkfs.*' },
        { class: 'B', pattern: 'reboot' },
        { class: 'B', pattern: 'shutdown -h' },
      ],
      custom: ['systemctl restart'],
    },
  }),
  'logs.settings': () => ok({ retentionDays: 7, fsyncIntervalMs: 2000, maxProjectBytes: 134217728 }),
  'serialLog/logs/settings': () => ok({ retentionDays: 7, fsyncIntervalMs: 2000, maxProjectBytes: 134217728 }),
  'logs.sessions': () => ok({ sessions: [] }),
  // 落盘索引由 SerialLogModel 的接缝读 `serialLog/logs/sessions`；两个名字各留一条。
  'serialLog/logs/sessions': () => ok({ sessions: [] }),
  'logs.prune': () => ok({ deleted: 0, evicted: 0, freedBytes: 0, errors: [], failed: false }),
  'serialLog/logs/prune': () => ok({ deleted: 0, evicted: 0, freedBytes: 0, errors: [], failed: false }),
  ...overrides,
});

/** 只在"点完按钮以后"才换的剧本片段。 */
const DELAY = (ms, envelope) => ({ delayMs: ms, envelope });

/** P7 的清理统计（dryRun 与执行共用 `logs.prune`）。 */
const pruneStats = (sessions, bytes) => () => ok({ deleted: sessions, evicted: 0, freedBytes: bytes, errors: [], failed: false });

/** 历史记录（P8/P9 读 localStorage 里的会话历史；`logs/sessions` 只给落盘状态）。 */
const HISTORY = [
  { key: 'h1', transport: 'serial', origin: 'human', name: '烧录-温控板', path: 'COM3', baudRate: 115200, projectKey: 'dsh-io-workbench', lastUsedAt: Date.now() - 3_600_000, archivedAt: Date.now() - 3_000_000, lastSessionId: 's1', lines: [
    { text: 'temp=23.5 hum=41', hostTime: Date.now() - 3_590_000, source: 'rx' },
    { text: 'AT+RESET', hostTime: Date.now() - 3_580_000, source: 'tx' },
  ] },
  { key: 'h2', transport: 'serial', origin: 'ai', name: '抓日志', path: 'COM4', baudRate: 921600, projectKey: 'dsh-io-workbench', lastUsedAt: Date.now() - 7_200_000, archivedAt: Date.now() - 7_000_000, lastSessionId: 's2', lines: [
    { text: '[boot] esp32 v4.4.1', hostTime: Date.now() - 7_100_000, source: 'rx' },
  ] },
  { key: 'h3', transport: 'serial', origin: 'human', name: '人工临时', path: 'COM5', baudRate: 115200, projectKey: '', lastUsedAt: Date.now() - 86_400_000, archivedAt: Date.now() - 86_000_000, lastSessionId: 's5', lines: [
    { text: 'hello', hostTime: Date.now() - 86_000_000, source: 'human' },
  ] },
  { key: 'h4', transport: 'ssh', origin: 'human', name: 'dev1', user: 'dev', host: 'dev1.local', port: 22, projectKey: 'dsh-io-workbench', lastUsedAt: Date.now() - 180_000_000, archivedAt: Date.now() - 179_000_000, lastSessionId: 's3', lines: [] },
];

/** 设备区（P13）读 localStorage 的设备表。 */
const DEVICES = [
  { key: 'd1', transport: 'serial', name: 'CP2102 USB to UART Bridge', deviceLabel: 'CP2102', path: 'COM3', stableId: 'USB\\VID_10C4&PID_EA60\\0001', kind: 'bridge', projectKey: 'dsh-io-workbench', lastUsedAt: Date.now() - 3_600_000, createdAt: Date.now() - 3_600_000 },
  { key: 'd2', transport: 'serial', name: 'USB-SERIAL CH340', deviceLabel: 'CH340', path: 'COM5', stableId: 'USB\\VID_1A86&PID_7523\\0003', kind: 'bridge', projectKey: 'dsh-io-workbench', lastUsedAt: Date.now() - 7_200_000, createdAt: Date.now() - 7_200_000 },
];

/* ── 阶段 4：一板一页紧凑摘要的无板夹具投影 ────────────────────────────────────────
 *
 * 只在截图驱动里使用：轴来源以 `fixture` 开头，渲染层会在摘要上标「夹具模拟，不是实机
 * 结果」。设备/绑定/六轴全部按批次 1A `devices.state` 的实际形状给，不伪装成实板观测。
 */
const DEVICE_NOW = Date.now();

const fixtureAxis = (value, { reason = null, source = 'fixture:host', last = null } = {}) => ({
  value,
  source,
  observedAt: DEVICE_NOW - 1000,
  ttlMs: 30_000,
  validUntil: DEVICE_NOW + 29_000,
  unavailableReason: reason,
  lastObservation: last,
});

const fixtureAxes = (values, options = {}) => Object.fromEntries(
  Object.entries(values).map(([name, value]) => [name, fixtureAxis(value, {
    ...options,
    ...(name === 'interface' ? { source: 'fixture:session' } : {}),
    ...(name === 'probe' ? { source: 'fixture:probe' } : {}),
  })]),
);

const fixtureDevice = (overrides = {}) => ({
  deviceId: 'dev-fixture-1',
  projectKey: 'dsh-io-workbench',
  alias: 'NUCLEO-F411RE（虚拟板）',
  identityEvidence: [{ kind: 'device-identity', value: 'BOARD-FIXTURE-1', source: 'fixture', observedAt: DEVICE_NOW }],
  binding: 'candidate',
  control: { allowed: false, code: 'device/ambiguous', reason: 'binding-only-candidate' },
  endpoints: [{
    endpointId: 'serial:PNP-FIXTURE',
    projectKey: 'dsh-io-workbench',
    kind: 'serial',
    locator: 'COM3',
    generation: 1,
    binding: 'candidate',
    deviceId: 'dev-fixture-1',
    bindingEvidence: [
      { kind: 'pnp', value: 'PNP-FIXTURE', source: 'fixture', observedAt: DEVICE_NOW },
      { kind: 'session-port', value: 'COM3', source: 'fixture', observedAt: DEVICE_NOW },
    ],
    present: true,
    observedAt: DEVICE_NOW,
    source: 'fixture',
  }],
  candidates: [],
  history: [],
  axes: fixtureAxes({
    interface: 'online',
    probe: 'absent',
    target: 'unknown',
    cpu: 'unknown',
    firmware: 'unknown',
    occupancy: 'idle',
  }),
  capturedAt: DEVICE_NOW,
  ...overrides,
});

const DEVICE_LIST = {
  projectKey: 'dsh-io-workbench',
  devices: [fixtureDevice()],
  unboundEndpoints: [],
  capturedAt: DEVICE_NOW,
};

const DEVICE_STATE = {
  ...fixtureDevice(),
  recent: {
    feedback: {
      text: '[boot] NUCLEO-F411RE virtual board · demo firmware 1.0（夹具输出）',
      hostTime: DEVICE_NOW - 1200,
      source: 'device',
      sessionId: 's1',
    },
    evidenceRef: { kind: 'raw', sessionId: 's1', byteOffset: 642, at: DEVICE_NOW },
    capturedAt: DEVICE_NOW,
  },
};

/** 断线夹具：六轴 unknown+disconnected，端点 offline+present=false，保留 lastObservation。 */
const DISCONNECTED_AXES = fixtureAxes({
  interface: 'unknown',
  probe: 'unknown',
  target: 'unknown',
  cpu: 'unknown',
  firmware: 'unknown',
  occupancy: 'unknown',
}, {
  reason: 'disconnected',
  last: {
    value: 'online',
    source: 'fixture:session',
    observedAt: DEVICE_NOW - 4000,
  },
});

const DISCONNECTED_DEVICE = fixtureDevice({
  binding: 'offline',
  control: { allowed: false, code: 'device/target-absent', reason: 'binding-offline' },
  endpoints: [{
    ...fixtureDevice().endpoints[0],
    binding: 'offline',
    present: false,
    observedAt: DEVICE_NOW - 4000,
  }],
  candidates: [],
  history: [{
    ...fixtureDevice().endpoints[0],
    binding: 'offline',
    present: false,
  }],
  axes: DISCONNECTED_AXES,
});

const DISCONNECTED_LIST = {
  projectKey: 'dsh-io-workbench',
  devices: [DISCONNECTED_DEVICE],
  unboundEndpoints: [],
  capturedAt: DEVICE_NOW,
};

const DISCONNECTED_STATE = {
  ...DISCONNECTED_DEVICE,
  recent: {
    feedback: {
      text: '[boot] ready（断线前最后一次设备输出）',
      hostTime: DEVICE_NOW - 4200,
      source: 'device',
      sessionId: 's1',
    },
    evidenceRef: { kind: 'raw', sessionId: 's1', byteOffset: 642, at: DEVICE_NOW - 4000 },
    capturedAt: DEVICE_NOW,
  },
};

/** 查看器的一页 NDJSON（`logs/read` 的 `bytes` 是 base64）。 */
const viewerPage = (lines) => {
  const text = lines.map((entry) => JSON.stringify({ t: Date.now(), s: entry.source, x: entry.text })).join('\n') + '\n';
  return Buffer.from(text, 'utf8').toString('base64');
};

const click = (selector) => ({ kind: 'click', selector });
const type = (selector, value) => ({ kind: 'type', selector, value });
const press = (selector, key) => ({ kind: 'press', selector, key });
const until = (selector, timeoutMs) => ({ kind: 'until', selector, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
const hover = (selector) => ({ kind: 'hover', selector });
const evaluate = (code) => ({ kind: 'eval', code });
const wait = (ms) => ({ kind: 'wait', ms });
const seed = (key, value) => ({ kind: 'seed', key, value });
/** 主进程侧的一条主机事件（渲染层没有伪造它的能力）。 */
const hostEvent = (event, data = {}) => ({ kind: 'hostEvent', event, data });

/** 写 localStorage 后重载：P8/P9/P13 的数据来源在浏览器存储里。 */
const seeded = (pairs) => pairs.flatMap(([key, value]) => [seed(key, value), { kind: 'reload' }]);

/** 查看器的一页回执（`logs.read` 与 `serialLog/logs/read` 两个接缝共用同一份）。 */
const viewerReply = () => ok({
  bytes: viewerPage([
    { source: 'rx', text: '[boot] esp32 v4.4.1 ready' },
    { source: 'tx', text: 'AT+READ?' },
    { source: 'flash', text: 'writing 0x0000…' },
    { source: 'rx', text: `temp=23.5 hum=41 pressure=1013.25hPa ${'x'.repeat(160)}` },
    { source: 'sys', text: 'stream paused for flash' },
  ]),
  nextOffsetBytes: 4096,
  eof: true,
  badLines: 0,
});

export const SCENARIOS = [
  {
    id: 'S01', page: 'P0', state: '正常', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [],
    expect: ['顶栏三段对齐', '侧栏 264', '内容区无横向滚动'],
  },
  {
    id: 'S02', page: 'P0', state: '加载', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(), holdEvents: true,
    steps: [wait(400)],
    expect: ['骨架 6 行等高', 'chip「启动中」黄', '⏻ 与 [+] 禁用'],
  },
  {
    id: 'S03', page: 'P0', state: '空', viewport: '1440x900', needs: 'scripted',
    // K5：三个列表来源一起置空；只改 sessions.list 会留下 P2 的活动 pane。
    sessions: [], script: baseScript({
      'sessions.list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: [] }),
    }),
    steps: [],
    expect: ['主按钮只有一处（P1 空态卡）', '内容区只有图标 + 副文', '顶栏 [+] 可用'],
  },
  {
    id: 'S04', page: 'P0', state: '只读（退出中）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'host.shutdown': () => DELAY(30_000, ok({ total: 5 })) }),
    steps: [click('#sh-power'), until('[data-sh-quit-sheet="confirm"]'), click('[data-sh-quit-action="quit"]'), until('[data-sh-quit-sheet="stopping"]')],
    expect: ['内容区 55% 透明', '遮罩不盖顶栏', '顶栏进度文案不换行'],
  },
  {
    id: 'S05', page: 'P0', state: '错误（主机崩溃）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(), crashBeforeSteps: true,
    steps: [until('[data-sh-crash-banner]', 60_000)],
    expect: ['danger 横幅贴内容区顶部', 'chip 红', '树全行灰'],
  },
  {
    id: 'S06', page: 'P0', state: '正常', viewport: '1920x1080', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [],
    expect: ['侧栏不随窗口拉宽', '内容区多出的宽度给日志区', '顶栏产品名不居中漂移'],
  },
  {
    id: 'S07', page: 'P0', state: '正常', viewport: '1024x640', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [],
    expect: ['标签页横向滚动条出现但不压字', '动作行按现有规则换行', '发送栏不被挤掉'],
  },
  {
    id: 'S08', page: 'P1', state: '正常', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [],
    expect: ['三层缩进 8/22/36', '计数与名称右对齐', 'AI 徽标 18px 高不撑行高'],
  },
  {
    id: 'S09', page: 'P1', state: '空', viewport: '1440x900', needs: 'scripted',
    sessions: [], script: baseScript({
      'sessions.list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: [] }),
    }),
    steps: [],
    expect: ['`+` 图标 16px', '标题 14/500', '副文 12', '主按钮 30px 高'],
  },
  {
    id: 'S10', page: 'P1', state: '分支空', viewport: '1440x900', needs: 'scripted',
    sessions: UNCAT_ONLY, script: baseScript({ 'sessions.list': () => ok({ sessions: UNCAT_ONLY, projectKey: 'dsh-io-workbench' }) }),
    steps: [],
    expect: ['「还没有会话」单行不换行', 'hover 变「在此新建」前后宽度不跳动'],
  },
  {
    id: 'S11', page: 'P1', state: '未分类（有内容）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [],
    expect: ['固定在末位', '不分 agent 层', '行内 agent 徽标存在但不抢名称'],
  },
  {
    id: 'S12', page: 'P1', state: '打开中（乐观）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'serial.open': () => DELAY(30_000, ok({ session: session({ id: 's9', name: 'COM4 #1', path: 'COM4' }) })) }),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]'),
      click('[data-sh-new-type="serial"]'), until('[data-sh-new-field="path"]'),
      { kind: 'change', selector: '[data-sh-new-input="path"], [data-sh-new-select="path"]', value: 'COM4' },
      click('[data-sh-new-action="create"]'), until('[data-sh-tree-opening]')],
    expect: ['行 70% 透明 + 黄点 + 「打开中」pill', '⋯ 不可点'],
  },
  {
    id: 'S13', page: 'P1', state: '关闭中（乐观）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'sessions.close': () => DELAY(30_000, ok({})) }),
    steps: [click('[data-sh-tree-close="s2"]'), until('[data-sh-close-pill="s2"]')],
    expect: ['行 40% 透明 + 灰点 + 「关闭中」pill', '对应标签页 × 为禁用色'],
  },
  {
    id: 'S14', page: 'P1', state: '会话错误', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'sessions.close': () => ({ ok: false, error: { code: 'session/close-failed', message: '端口被占用' } }) }),
    steps: [click('[data-sh-tree-close="s2"]'), until('[data-sh-close-toast]'), hover('[data-sh-tree-row="s:s2"]')],
    expect: ['红点 + 副行「打开失败：{原因}」单行省略', '[重试] 只在 hover/选中行出现'],
  },
  {
    id: 'S15', page: 'P1', state: '菜单（会话 ⋯）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-sh-tree-menu="s:s1"]'), until('[data-sh-tree-session-menu="s1"]')],
    expect: ['菜单 8px 圆角 + shadow-1', '禁用项灰且 title 有原因', '危险项红色仅「关闭会话」'],
  },
  {
    id: 'S16', page: 'P2', state: '未选中', viewport: '1440x900', needs: 'scripted',
    // K5：树里有一排会话但都不 active；P2 的会话模型必须是空的（否则第一条会被自动选中）。
    sessions: NO_ACTIVE, script: baseScript({
      'sessions.list': () => ok({ sessions: NO_ACTIVE, projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: NO_ACTIVE }),
    }),
    steps: [],
    expect: ['图标 44px 居中', '标题 14/500', '副文 12', '无按钮', '与 S03 内容区一致'],
  },
  {
    id: 'S17', page: 'P2', state: '加载（打开中）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({
      'serial.open': () => DELAY(30_000, ok({ session: session({ id: 's9', name: 'COM4 #1', path: 'COM4', state: 'connected' }) })),
    }),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]'),
      click('[data-sh-new-type="serial"]'), until('[data-sh-new-field="path"]'),
      { kind: 'change', selector: '[data-sh-new-select="path"]', value: 'COM4' },
      click('[data-sh-new-action="create"]'), until('[data-sh-new-action="create"][disabled]')],
    expect: ['标签页已出现', '骨架 3 条', '文案「正在打开 COM3 · 115200…」用等宽端点'],
  },
  {
    id: 'S18', page: 'P2', state: '正常（串口）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(), streams: (id) => [streamSnapshot(NORMAL.find((row) => row.id === id) ?? NORMAL[0])],
    steps: [],
    expect: ['14 区块齐', '日志行高 27', '来源色 AI 紫、人工 琥珀'],
  },
  {
    // N1：文件名不再写「未挂载」——xterm 已在壳里渲染，SSH 就是 SSH。
    id: 'S19', page: 'P2', state: 'SSH', viewport: '1440x900', needs: 'scripted',
    // P2 的内容区按主机投影的 active 会话落 pane：让 s3 一开始就是 active。
    sessions: NORMAL.map((row) => ({ ...row, active: row.id === 's3' })),
    script: baseScript({
      'sessions.list': () => ok({ sessions: NORMAL.map((row) => ({ ...row, active: row.id === 's3' })), projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: NORMAL.map((row) => ({ ...row, active: row.id === 's3' })), projectKey: 'dsh-io-workbench' }),
      'serialLog/session/current': () => ok({ session: NORMAL[2], projectKey: 'dsh-io-workbench' }),
    }),
    seeds: [['io-workbench.shell.session-tree.expanded', { 'a:dsh-io-workbench/Orca 机器人': { expanded: true }, 'p:dsh-io-workbench': { expanded: true } }]],
    streams: (id) => (id === 's3' ? [sshReady(NORMAL[2]), sshScreen()] : []),
    // U36 B9：壳模式下点树行要驱动 P2——点 SSH 会话即切 pane。
    steps: [until('[data-sh-tree-row="s:s3"]', 20_000), click('[data-sh-tree-row="s:s3"]'),
      until('[data-dsl-pane="s3"]', 20_000), until('[data-dsl-terminal-session="s3"] .xterm-screen', 20_000), wait(1_500)],
    expect: ['红色「已拦截」条在 xterm 之上不遮画面', 'SSH 会话点开即渲染 xterm（同源 vendored 资产）', '输入仲裁状态可见'],
  },
  {
    id: 'S20', page: 'P2', state: '断流三提示', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    // 快照给两份 Host 账（已丢 137 行 / 已归档 42 行），再补一帧跳号的 data（Host 背压丢了 39 行）
    // → 三条提示各自成立；「已中断 N 秒」由模型在无帧几秒后自己点亮，所以最后等 5 秒。
    streams: (id) => (id === 's1' ? [
      streamSnapshot(NORMAL[0], LOG_LINES, { droppedLines: 137, archivedLines: 42, streamSeq: 1, streamLines: 100 }),
      { type: 'data', session: NORMAL[0], lines: [line('rx', 'temp=24.1')], streamSeq: 6, streamLines: 140 },
    ] : []),
    steps: [wait(5_000)],
    expect: ['三条可同时出现且互不覆盖', '每条都有 11px 说明行'],
  },
  {
    id: 'S21', page: 'P2', state: '错误', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    // 数据面 state 帧（§4.5 数据面）带 code/message：错误卡的三段就来自这一帧。
    streams: (id) => (id === 's1' ? [
      streamSnapshot(NORMAL[0]),
      { type: 'state', state: 'error', code: 'serial/read-failed', message: '读取失败：设备无响应（0x1F）' },
    ] : []),
    steps: [],
    expect: ['错误标题 / 正文 / `code · message` 三段', '[重试] 与其它动作行按钮同高'],
  },
  {
    id: 'S22', page: 'P2', state: '只读（关闭中）', viewport: '1440x900', needs: 'scripted',
    // 模型自己的关闭出口（标签页 ×）→ `#freezeForClose`（disconnecting），P2 因此进入只读；
    // 树行 × 只动树的乐观面，不会让 pane 变只读（U36 K4）。
    sessions: NORMAL,
    // 真 Host 在关闭在飞时把会话投影成公共态 `closing`（`serial-service.js`）；这里照抄，
    // 否则 2s 一次的 session/list 轮询会用旧 `open` 把 disconnecting 冲掉（K4 实测踩到）。
    script: (() => {
      let closing = false;
      const rows = () => NORMAL.map((row) => (row.id === 's1' && closing ? { ...row, state: 'closing' } : row));
      return baseScript({
        'serialLog/session/close': () => { closing = true; return DELAY(30_000, ok({})); },
        'sessions.list': () => ok({ sessions: rows(), projectKey: 'dsh-io-workbench' }),
        'serialLog/session/list': () => ok({ sessions: rows(), projectKey: 'dsh-io-workbench' }),
        'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: rows() }),
      });
    })(),
    steps: [
      click('[data-dsl-action="close-tab"][data-dsl-session-id="s1"]'),
      until('[data-dsl-stream-frozen="s1"]', 20_000),
      wait(600),
      evaluate(`(() => {
        const send = document.querySelector('[data-dsl-pane="s1"] [data-dsl-action="send"]');
        const input = document.querySelector('[data-dsl-pane="s1"] .dsl-tc-input');
        const rows = [...document.querySelectorAll('[data-dsl-pane-actions="s1"] button')];
        return {
          sendDisabled: send === null ? null : send.disabled,
          placeholder: input === null ? null : input.placeholder,
          actionButtons: rows.length,
          actionDisabled: rows.filter((node) => node.disabled === true).length,
          panes: document.querySelectorAll('[data-dsl-pane="s1"]').length,
          inputs: [...document.querySelectorAll('.dsl-tc-input')].map((node) => ({ disabled: node.disabled, placeholder: node.placeholder })),
          sends: [...document.querySelectorAll('[data-dsl-action="send"]')].map((node) => ({ disabled: node.disabled, bg: getComputedStyle(node).backgroundColor, color: getComputedStyle(node).color })),
          inputRect: input === null ? null : JSON.stringify(input.getBoundingClientRect()),
        };
      })()`),
    ],
    expect: ['动作行全按钮 disabled', '发送栏禁用且 placeholder 说明原因'],
    measure: ['[data-dsl-stream-frozen]', '.dsl-term-composer'],
  },
  {
    id: 'S23', page: 'P2', state: '烧录中', viewport: '1440x900', needs: 'scripted',
    sessions: FLASHING, script: baseScript({
      // 与真 Host 一致：烧录中的 serial 会话在 session/list 里就是 flashing（否则 2s 轮询
      // 会用旧 open 把烧录态冲掉）。
      'sessions.list': () => ok({ sessions: FLASHING, projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: FLASHING, projectKey: 'dsh-io-workbench' }),
      'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions: FLASHING }),
    }),
    streams: (id) => (id === 's1' ? [
      streamSnapshot(NORMAL[0], LOG_LINES),
      { type: 'state', state: 'flashing', message: '烧录中：串口暂停' },
    ] : []),
    steps: [wait(600), evaluate(`(() => {
      const banner = document.querySelector('[data-dsl-presence="flashing"]');
      const send = document.querySelector('[data-dsl-pane="s1"] [data-dsl-action="send"]');
      const input = document.querySelector('[data-dsl-pane="s1"] .dsl-tc-input');
      return {
        flashingBanner: banner !== null,
        bannerText: banner === null ? null : banner.textContent,
        flashRows: document.querySelectorAll('[data-dsl-source="flash"]').length,
        sendDisabled: send === null ? null : send.disabled,
        placeholder: input === null ? null : input.placeholder,
        bannerRect: banner === null ? null : JSON.stringify(banner.getBoundingClientRect()),
        bannerDisplay: banner === null ? null : getComputedStyle(banner).display,
        sendBg: send === null ? null : getComputedStyle(send).backgroundColor,
      };
    })()`), wait(400)],
    expect: ['顶部黄条', '`flash` 来源行标记', '串口暂停期间发送栏禁用'],
    measure: ['[data-dsl-presence="flashing"]', '.dsl-term-composer'],
  },
  {
    id: 'S24', page: 'P2', state: '设备离线', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    streams: (id) => (id === 's1' ? [
      streamSnapshot(NORMAL[0], LOG_LINES),
      { type: 'state', state: 'waiting-device', message: '设备离线：CP2102 不在总线上', presencePolicy: 'strict' },
    ] : []),
    steps: [wait(1_200)],
    expect: ['presence 提示 + 「发送/烧录已禁用」原因', '日志仍可滚动'],
  },
  {
    id: 'S25', page: 'P3', state: '默认（COM）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]')],
    expect: ['分支行 sticky', '两张选择卡等宽等高', '表单 label 左对齐列宽一致'],
    measure: ['.sh-new-overlay', '.sh-dialog'],
  },
  {
    id: 'S26', page: 'P3', state: 'SSH 表单', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]'),
      click('[data-sh-new-type="ssh"]'), until('[data-sh-new-field="host"]')],
    expect: ['字段顺序：档案→主机→端口→用户→认证→身份文件/密码→名称', '长文案不错位'],
    measure: ['.sh-new-overlay', '.sh-dialog'],
  },
  {
    id: 'S27', page: 'P3', state: '校验失败', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]'),
      click('[data-sh-new-type="serial"]'), until('[data-sh-new-field="path"]'),
      click('[data-sh-new-action="create"]'), until('[data-sh-new-field-error]')],
    expect: ['错误文案贴字段下方 4px', '字段边框 danger', '[创建] 仍可点'],
    measure: ['.sh-new-overlay', '.sh-dialog'],
  },
  {
    id: 'S28', page: 'P3', state: '提交中', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'serial.open': () => DELAY(30_000, ok({})) }),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]'),
      click('[data-sh-new-type="serial"]'), until('[data-sh-new-field="path"]'),
      { kind: 'change', selector: '[data-sh-new-select="path"]', value: 'COM4' },
      click('[data-sh-new-action="create"]'), until('[data-sh-new-action="create"][disabled]')],
    expect: ['按钮「正在打开…」宽度不跳', '全字段禁用'],
    measure: ['.sh-new-overlay', '.sh-dialog'],
  },
  {
    id: 'S29', page: 'P3', state: '提交失败', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({
      'serial.open': () => ({ ok: false, error: { code: 'port/busy', message: 'COM4 被另一个程序占用' } }),
    }),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]'),
      click('[data-sh-new-type="serial"]'), until('[data-sh-new-field="path"]'),
      { kind: 'change', selector: '[data-sh-new-select="path"]', value: 'COM4' },
      click('[data-sh-new-action="create"]'), until('[data-sh-new-error]')],
    expect: ['错误条在表单上方、弹层不关', '原因码等宽、单行省略并可复制'],
    measure: ['.sh-new-overlay', '.sh-dialog'],
  },
  {
    id: 'S30', page: 'P3', state: '无端口', viewport: '1024x640', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'ports.list': () => ok({ ports: [] }) }),
    steps: [click('[data-sh-tree-action="new-session"]'), until('[data-sh-new-sheet]')],
    expect: ['提示与 ⟳ 同行', '弹层不超 72vh'],
    measure: ['.sh-new-overlay', '.sh-dialog'],
  },
  {
    id: 'S31', page: 'P4', state: '编辑中', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-sh-tree-menu="s:s1"]'), until('[data-sh-tree-session-menu="s1"]'),
      click('[data-sh-tree-session-menu-item="rename"]'), until('[data-sh-rename-input="s1"]')],
    expect: ['输入框宽度 160–240 且不撑破行', '全选高亮', '胶囊括号仍在'],
  },
  {
    id: 'S32a', page: 'P4', state: '保存中', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'sessions.rename': () => DELAY(30_000, ok({ session: { ...NORMAL[0], name: '烧录-温控板-2' } })) }),
    steps: [click('[data-sh-tree-menu="s:s1"]'), until('[data-sh-tree-session-menu="s1"]'),
      click('[data-sh-tree-session-menu-item="rename"]'), until('[data-sh-rename-input="s1"]'),
      type('[data-sh-rename-input="s1"]', '烧录-温控板-2'), press('[data-sh-rename-input="s1"]', 'Enter'),
      until('[data-sh-rename-state="pending"]')],
    expect: ['pending 虚线底仅 1px'],
  },
  {
    id: 'S32b', page: 'P4', state: '回滚', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'sessions.rename': () => ({ ok: false, error: { code: 'session/rename-failed', message: '名称被拒绝' } }) }),
    steps: [click('[data-sh-tree-menu="s:s1"]'), until('[data-sh-tree-session-menu="s1"]'),
      click('[data-sh-tree-session-menu-item="rename"]'), until('[data-sh-rename-input="s1"]'),
      type('[data-sh-rename-input="s1"]', '烧录-温控板-2'), press('[data-sh-rename-input="s1"]', 'Enter'),
      until('[data-sh-rename-toast]')],
    expect: ['回滚后左竖条 2px danger', 'Toast 不遮该行'],
    measure: ['[data-sh-rename-toast]'],
  },
  {
    id: 'S33', page: 'P5', state: '关闭中', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'sessions.close': () => DELAY(30_000, ok({})) }),
    steps: [click('[data-sh-tree-close="s1"]'), until('[data-sh-close-pill="s1"]')],
    expect: ['行灰但仍在树内', '标签页 dot 变灰'],
  },
  {
    id: 'S34', page: 'P6', state: '默认', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('#sh-power'), until('[data-sh-quit-sheet="confirm"]')],
    expect: ['清单分组（项目／agent）+ 每行徽标', '[退出主机] danger，[取消] secondary'],
    measure: ['.sh-dialog', '[data-sh-quit-row]'],
  },
  {
    id: 'S35', page: 'P6', state: 'agent 在用 + 烧录中', viewport: '1440x900', needs: 'scripted',
    sessions: CUT_LIST, script: cutScript(),
    steps: [click('#sh-power'), until('[data-sh-quit-sheet="confirm"]')],
    expect: ['warning 条在标题下、清单上', '「Agent 在用」「烧录中」两徽标不同色'],
    measure: ['.sh-dialog', '[data-sh-quit-agent]', '[data-sh-quit-flash]'],
  },
  {
    id: 'S36', page: 'P6', state: '退出中', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'host.shutdown': () => DELAY(30_000, ok({ total: NORMAL.length })) }),
    // 进度 total 是 5 条会话：把树的分支都展开，画面里数得出来的是同一批 5 行。
    seeds: [['io-workbench.shell.session-tree.expanded', {
      'p:dsh-io-workbench': { expanded: true },
      'p:m2m-web-agent': { expanded: true },
      'a:dsh-io-workbench/Claude Code': { expanded: true },
      'a:dsh-io-workbench/Orca 机器人': { expanded: true },
      'a:m2m-web-agent/Codex': { expanded: true },
    }]],
    steps: [click('#sh-power'), until('[data-sh-quit-sheet="confirm"]'), click('[data-sh-quit-action="quit"]'), until('[data-sh-quit-sheet="stopping"]'),
      evaluate(`(() => {
        const progress = document.querySelector('[data-sh-quit-action="quit"]');
        return {
          progressText: progress === null ? null : progress.textContent,
          cutRows: document.querySelectorAll('[data-sh-quit-row]').length,
          treeSessions: document.querySelectorAll('[data-sh-tree-row^="s:"]').length,
        };
      })()`)],
    expect: ['按钮进度文案含 done/total', '遮罩不可点视觉'],
  },
  {
    id: 'S37', page: 'P6', state: '退出失败', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'host.shutdown': () => ({ ok: false, error: { code: 'session/close-timeout', message: 'COM4 · 115200（抓日志）未能关闭' } }) }),
    steps: [click('#sh-power'), until('[data-sh-quit-sheet="confirm"]'), click('[data-sh-quit-action="quit"]'), until('[data-sh-quit-error]')],
    expect: ['错误条含会话名 + 原因两段', '[重试][取消] 并存'],
  },
  {
    id: 'S38', page: 'P7', state: '默认', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'logs.prune': pruneStats(3, 134_217_728) }),
    steps: [click('[data-sh-tree-menu="p:uncategorized"]'), until('[data-sh-uncat-menu]'),
      click('[data-sh-uncat-menu-item="prune"]'), until('[data-sh-uncat-body="ready"]')],
    expect: ['统计句含会话数与大小', '[清空] danger', '正文写清「不关闭会话」'],
    measure: ['[data-sh-uncat-prune-overlay]', '[data-sh-uncat-prune]'],
  },
  {
    id: 'S39a', page: 'P7', state: '空', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({ 'logs.prune': pruneStats(0, 0) }),
    steps: [click('[data-sh-tree-menu="p:uncategorized"]'), until('[data-sh-uncat-menu]'),
      click('[data-sh-uncat-menu-item="prune"]'), until('[data-sh-uncat-prune="empty"]')],
    expect: ['空态 [清空] 禁用'],
    measure: ['[data-sh-uncat-prune-overlay]', '[data-sh-uncat-prune]'],
  },
  {
    id: 'S39b', page: 'P7', state: '失败', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript({
      // 预演（dryRun）正常，真正清空那一次失败：失败态是"确认之后"的画面。
      'logs.prune': (() => {
        let calls = 0;
        return () => {
          calls += 1;
          return calls === 1
            ? ok({ deleted: 3, evicted: 0, freedBytes: 134_217_728, errors: [], failed: false })
            : { ok: false, error: { code: 'logs/prune-failed', message: '2 个目录被占用' } };
        };
      })(),
    }),
    steps: [click('[data-sh-tree-menu="p:uncategorized"]'), until('[data-sh-uncat-menu]'),
      click('[data-sh-uncat-menu-item="prune"]'), until('[data-sh-uncat-body="ready"]'),
      click('[data-sh-uncat-confirm]'), until('[data-sh-uncat-error="failed"]')],
    expect: ['失败态错误条含失败目录数'],
    measure: ['[data-sh-uncat-prune-overlay]', '[data-sh-uncat-prune]', '[data-sh-uncat-error]'],
  },
  {
    id: 'S40', page: 'P8', state: '归档（未分类键）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(), seeds: [['dsh.serial-log.session-history.v1', HISTORY]],
    steps: [click('[data-sh-tree-menu="p:uncategorized"]'), until('[data-sh-uncat-menu]'),
      click('[data-sh-uncat-menu-item="archive"]'), until('[data-dsl-history-filter]')],
    expect: ['键显示「未分类」而非 `uncategorized`', '四态徽标色不同'],
  },
  {
    id: 'S41', page: 'P9', state: '历史（含未分类分组）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(), seeds: [['dsh.serial-log.session-history.v1', HISTORY]],
    steps: [click('[data-sh-tree-menu="p:uncategorized"]'), until('[data-sh-uncat-menu]'),
      click('[data-sh-uncat-menu-item="archive"]'), until('[data-dsl-history-filter]'),
      // U36 B10：「未分类」桶与树同口径，分组里必须真的有 h3 这一条。
      until('[data-dsl-history-entry="h3"]', 20_000), wait(600)],
    expect: ['分组头 11px', '未分类分组与树节点同名'],
  },
  {
    id: 'S42', page: 'P10', state: '查看器', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL,
    script: baseScript({
      // 落盘索引读的是 SerialLogModel 的接缝动作名（`serialLog/logs/sessions`）。
      'logs.sessions': () => ok({ sessions: [
        { sessionId: 's1', directoryName: 's1', directoryIndex: 1, fileKind: 'ndjson', bytes: 4096, createdAt: Date.now() - 3_600_000, closedAt: Date.now() - 3_500_000 },
      ] }),
      'serialLog/logs/sessions': () => ok({ sessions: [
        { sessionId: 's1', directoryName: 's1', directoryIndex: 1, fileKind: 'ndjson', bytes: 4096, createdAt: Date.now() - 3_600_000, closedAt: Date.now() - 3_500_000 },
      ] }),
      'logs.read': viewerReply,
      'serialLog/logs/read': viewerReply,
    }),
    seeds: [['dsh.serial-log.session-history.v1', HISTORY]],
    // U36 B10：P10 的入口是历史行上的「查看」按钮（行状态 `archived` 才出现）。带过滤进场
    // 先看未分类组，再点 [显示全部] 回到分组列表，点 h1 落盘行的「查看」打开查看器。
    steps: [click('[data-sh-tree-menu="p:uncategorized"]'), until('[data-sh-uncat-menu]'),
      click('[data-sh-uncat-menu-item="archive"]'), until('[data-dsl-history-filter]'),
      click('[data-dsl-history-filter-clear]'), until('[data-dsl-history-group="com"]', 20_000),
      until('[data-dsl-action="log-view-open"]', 20_000),
      click('[data-dsl-action="log-view-open"]'), until('[data-dsl-log-viewer]', 20_000),
      // 「过滤只作用于已加载的 N 行」是过滤生效才出现的常驻说明：选一个来源让它现身。
      { kind: 'change', selector: '#dsl-log-viewer-source', value: 'rx' },
      until('[data-dsl-log-viewer-filter-scope]', 20_000), wait(600)],
    expect: ['两道闸门提示文案完整', '「过滤只作用于已加载的 N 行」常驻', '长行省略但可复制全文'],
    measure: ['[data-dsl-log-viewer]'],
  },
  {
    id: 'S43', page: 'P11', state: '设置（未设置保留天数）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-dsl-action="toggle-settings"]'), until('[data-dsl-settings]')],
    expect: ['输入框空 + 「未设置（跟随 Host 生效值：N 天）」', '生效值显示来自 Host'],
  },
  {
    id: 'S44', page: 'P11', state: '守卫规则弹层', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    steps: [click('[data-dsl-action="toggle-settings"]'), until('[data-dsl-settings]'),
      click('[data-dsl-guard-open="A"]'), until('[data-dsl-guard-scrim]')],
    expect: ['四类开关与规则弹层', '拦截计数右对齐'],
  },
  {
    id: 'S45', page: 'P12', state: '启动失败', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL,
    // U36 B3：走主进程的真实通道（`skylight:host-failed`）——主机没起来时把失败信封
    // 送到渲染层，P12 的 `code · message` 才有值。不再靠 `host.status` 假造 error 态。
    script: baseScript(),
    hostFailure: { code: 'host/start-failed', message: 'boot: cannot bind COM3（端口被别的程序占用）' },
    steps: [until('[data-sh-p12]', 20_000)],
    expect: ['卡片 420 居中', '`code · message` 等宽', '[重试] primary / [退出] secondary'],
    measure: ['.sh-dialog', '[data-sh-p12]'],
  },
  {
    id: 'S46', page: 'P12', state: '已停止（崩溃后）', viewport: '1024x640', needs: 'scripted',
    sessions: NORMAL, script: baseScript(),
    eventsAfterLoad: [{ type: 'host.state', data: { host: { state: 'error', pid: 0 } } }],
    crashAfterEvents: true,
    steps: [until('[data-sh-p12]', 20_000), wait(6_000)],
    expect: ['标题与副文均可见', '断开会话数写进副文'],
    measure: ['.sh-dialog'],
  },
  {
    id: 'S47a', page: 'P13', state: '设备区（空）', viewport: '1440x900', needs: 'scripted',
    // 设备表会记住每条见过的会话（模型层的既有行为）：要看「空」态就不能有会话/历史。
    sessions: [], script: baseScript({
      'sessions.list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
    }),
    steps: [until('[data-sh-devices-mounted]', 20_000), wait(600)],
    expect: ['空态一行'],
    measure: ['#sh-device-slot', '#sh-device-slot [data-dsl-pane="devices"]'],
  },
  {
    id: 'S47b', page: 'P13', state: '设备区（占用）', viewport: '1440x900', needs: 'scripted',
    sessions: [], script: baseScript({
      'sessions.list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
      'serialLog/session/list': () => ok({ sessions: [], projectKey: 'dsh-io-workbench' }),
    }), seeds: [['dsh.serial-log.devices.v1', DEVICES]],
    steps: [until('[data-dsl-device-key]', 20_000), wait(600)],
    expect: ['占用行 [连接] 显示「已连接」且禁用'],
    measure: ['#sh-device-slot', '#sh-device-slot [data-dsl-pane="devices"]'],
  },
  {
    id: 'S48', page: '跨页', state: '令牌一致性', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL, script: baseScript(), streams: (id) => [streamSnapshot(NORMAL.find((row) => row.id === id) ?? NORMAL[0])],
    seeds: [['dsh.serial-log.session-history.v1', HISTORY]],
    steps: [],
    expect: ['底色只用 bg-0…bg-4', '无透明卡片、无 1px 白边、无系统默认蓝'],
  },
  {
    // 阶段 4：一板一页摘要（无板夹具）。截图里的设备/绑定/六轴来自 scripted-host 的
    // `devices.*` 回答；渲染层把轴来源 `fixture:*` 标成「夹具模拟，不是实机结果」。
    id: 'S49', page: '一板一页摘要', state: '夹具模拟', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL,
    script: baseScript({
      'devices.list': () => ok(DEVICE_LIST),
      'devices.state': () => ok(DEVICE_STATE),
    }),
    steps: [until('[data-sh-device-summary]', 20_000), wait(1_200)],
    expect: ['摘要挂在选中会话区域上方', '绑定「候选」+ 五类徽标「无探针」', '夹具模拟标识可见',
      '操作者/动作/阶段/进度/等待原因「未提供（批次 2）」', '最近验证「未验证」', '外部「未接入」',
      '证据锚点 raw · byteOffset=642'],
    measure: ['[data-sh-device-summary]'],
  },
  {
    // 断线夹具：六轴 unknown+disconnected、端点 offline+present=false，保留最后观测。
    id: 'S50', page: '一板一页摘要', state: '夹具模拟（断线）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL,
    script: baseScript({
      'devices.list': () => ok(DISCONNECTED_LIST),
      'devices.state': () => ok(DISCONNECTED_STATE),
    }),
    steps: [until('[data-sh-device-summary]', 20_000), wait(1_200)],
    expect: ['五类徽标「断线」', '实时字段标「（已失效）」', '保留最后观测时间', '不显示在线/真实运行'],
    measure: ['[data-sh-device-summary]'],
  },
  {
    // 证据跳转：点摘要里的 raw 锚点 → 现有历史浏览器（不新造查看器）。
    id: 'S51', page: '一板一页摘要', state: '证据跳转（历史）', viewport: '1440x900', needs: 'scripted',
    sessions: NORMAL,
    script: baseScript({
      'devices.list': () => ok(DEVICE_LIST),
      'devices.state': () => ok(DEVICE_STATE),
    }),
    seeds: [['dsh.serial-log.session-history.v1', HISTORY]],
    steps: [
      until('[data-sh-device-summary]', 20_000),
      click('[data-sh-device-evidence-open="raw"]'),
      until('[data-dsl-history-scrim]', 20_000),
      wait(600),
    ],
    expect: ['证据锚点 raw · byteOffset=642 可见', '点击后打开现有历史浏览器', '摘要本身不被替换'],
  },
];
