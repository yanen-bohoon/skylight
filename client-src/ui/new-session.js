// U26 P3 新建会话：纯逻辑（本文件中段）+ 渲染（`renderNewSessionSheet`）。
//
// 弹层只做两件事——拼一张表单、把乐观提交挂出去；不持有会话状态、不订阅事件（U23 接缝
// 与 U25 树已经各自管着那份状态）。所以这里的"状态"只有一份表单草稿，和一条**乐观行**的
// 记录：提交那一刻树里已经插进去了，弹层不留副本。
//
// 契约钉子（改任何一条都要先改 U-standalone-host-tech-spec，§9.2）：
// - §4.4 C/§4.4 D：`serial.open` / `ssh.open` 的参数只认表里那一批；`project`/`agent`
//   不在参数里（K3，它们来自令牌），塞进去主机就判越权。
// - §4.4 C `name`：`trim` 后 0–40，空串/纯空白 = **缺省**（整个字段不发），由主机按
//   §3.5 填兜底名——壳不派生兜底名、也不发空串。
// - UI §9.2：新建 15s 只提示「仍在打开…」，**绝不判失败**；转错只有一条路——回执
//   `state=error`。计时器在这里只负责点亮提示。
import { BAUD_RATES, DEFAULT_PRESENCE_POLICY, SSH_DEFAULT_PORT, SSH_PORT_MAX, SSH_PORT_MIN } from '../lib/model-constants.js';
import { ACTION_NAMES } from '../../host/protocol.js';
import { UNCATEGORIZED_PROJECT_KEY } from '../../host/project-scope.js';
import { textValue } from '../lib/values.js';
import { formatMessage, translateZh, zh } from '../lib/i18n.js';

/**
 * 打开动作名只从冻结族表里取：名字只许住在 `host/protocol.js`（G4），在壳里再写一份
 * `'serial.open'` 就是第 40 个"定义点"。按后缀 `.open` 挑，不按下标——族表扩容或重排时
 * 下标会静默指向另一个动作。
 */
function frozenOpenAction(family, suffix) {
  const name = (ACTION_NAMES[family] ?? []).find((entry) => entry.endsWith(suffix));
  if (name === undefined) throw new Error(`new-session: ${family} has no ${suffix} action in the frozen table (§4.4)`);
  return name;
}

export const NEW_SESSION_ACTION = Object.freeze({
  serial: frozenOpenAction('SERIAL', '.open'),
  ssh: frozenOpenAction('SSH', '.open'),
});

/** §4.4 C 的名称上限；§4.4 C/§4.4 D 的其余边界在下面的校验里逐条对表。 */
export const NEW_SESSION_NAME_MAX = 40;
export const NEW_SESSION_HOST_MAX = 255;
export const NEW_SESSION_USER_MAX = 64;
export const NEW_SESSION_STABLE_ID_MAX = 128;

/** UI §9.2：15s 只是「仍在打开…」，不判失败。 */
export const NEW_SESSION_OPEN_HINT_MS = 15_000;

/** 缺席超时的档位（§4.4 C `absenceTimeoutMs`：0 = 无限等待）（zh 兼容默认标签）。 */
export const NEW_SESSION_ABSENCE_TIMEOUTS = Object.freeze([
  Object.freeze({ value: 0, label: zh.newSessionAbsenceInfinite }),
  Object.freeze({ value: 30_000, label: formatMessage(zh.newSessionSeconds, { seconds: 30 }) }),
  Object.freeze({ value: 60_000, label: formatMessage(zh.newSessionMinutes, { minutes: 1 }) }),
  Object.freeze({ value: 300_000, label: formatMessage(zh.newSessionMinutes, { minutes: 5 }) }),
  Object.freeze({ value: 600_000, label: formatMessage(zh.newSessionMinutes, { minutes: 10 }) }),
]);

/**
 * UI §4.4 的固定文案与失败文案。逐条照抄规格表的「失败文案」列，不在这里另造说法
 * （也说方言题：用户看到的就是验收表里那一行）（zh 兼容默认值）。
 */
export const NEW_SESSION_TEXT = Object.freeze({
  title: zh.newSessionTitle,
  branch: zh.newSessionBranch,
  typeSerial: zh.newSessionTypeSerial,
  typeSsh: zh.newSessionTypeSsh,
  uncategorized: UNCATEGORIZED_PROJECT_KEY,
  uncategorizedLabel: zh.treeUncategorized,
  openingNote: zh.newSessionOpeningNote,
  creating: zh.newSessionCreating,
  cancel: zh.cancel,
  create: zh.newSessionCreateAction,
  advanced: zh.newSessionAdvanced,
  profileNew: zh.newSessionProfileNew,
  refresh: zh.refreshPorts,
  errors: Object.freeze({
    port: zh.newSessionErrPort,
    stableId: zh.newSessionErrStableId,
    host: zh.newSessionErrHost,
    hostFormat: zh.newSessionErrHostFormat,
    user: zh.newSessionErrUser,
    userFormat: zh.newSessionErrUserFormat,
    portNumber: zh.newSessionErrPortNumber,
    identityFile: zh.newSessionErrIdentityFile,
    name: zh.newSessionErrName,
    baudRate: zh.newSessionErrBaudRate,
    type: zh.newSessionErrType,
    // U26 L4：缺席超时的错误文案不再错用稳定 ID 那句（下拉出错的兜底，正常流走不到）。
    absenceTimeoutMs: zh.newSessionErrAbsenceTimeout,
  }),
});

/** 二选一之前什么表单都不画（UI §4.4「类型：无（必须先选）」）。 */
export const DEFAULT_NEW_SESSION_FORM = Object.freeze({
  type: '',
  project: '',
  agent: '',
  openedBy: 'human',
  // 串口
  path: '',
  baudRate: 115200,
  presencePolicy: DEFAULT_PRESENCE_POLICY,
  stableId: '',
  absenceTimeoutMs: 0,
  dataBits: 8,
  parity: 'none',
  stopBits: 1,
  flow: 'none',
  rts: false,
  dtr: false,
  // SSH
  profileId: '',
  host: '',
  port: String(SSH_DEFAULT_PORT),
  user: '',
  authMode: 'external',
  identityFile: '',
  password: '',
  // 两边共用：§3.5 的人工名称（可空）
  name: '',
});

/**
 * 两侧各自的草稿只收**这一侧独有**的键：`name` 是两边共用的 §3.5 字段，`baudRate` /
 * `path` 在 SSH 那一侧是投影字段、不是表单值——把它们收进串口草稿，切到 SSH 时就会
 * 把串口的波特率摊进 SSH 表单（评审自测时撞到过）。
 */
const SERIAL_DRAFT_KEYS = Object.freeze([
  'path', 'baudRate', 'presencePolicy', 'stableId', 'absenceTimeoutMs',
  'dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr',
]);
const SSH_DRAFT_KEYS = Object.freeze([
  'profileId', 'host', 'port', 'user', 'authMode', 'identityFile', 'password',
]);

/** 只取侧别草稿里的那几个键（生成区共用 factory 作用域，名字带 `draft` 前缀避免撞名）。 */
function draftSubsetOf(form, keys) {
  const subset = {};
  for (const key of keys) subset[key] = form[key];
  return subset;
}

/** 两侧共用、切类型不该跟着变的字段（名称是 §3.5 的同一个值；借枝目标与来源也是）。 */
function sharedFieldsOf(form) {
  return { name: form.name, project: form.project, agent: form.agent, openedBy: form.openedBy };
}

/** 表单值里不带 `drafts`：它是快照的另一半，把它复制进草稿就会层层套娃。 */
function formValuesOf(form) {
  const values = {};
  for (const [key, value] of Object.entries(form ?? {})) {
    if (key !== 'drafts') values[key] = value;
  }
  return values;
}

/**
 * 控制字符一律去掉（§3.5 / §4.4 C：「去控制字符」）。用码点判而不是 `\p{Cc}`
 * 正则：字符串里混进一个 `\u0000` 时正则也能剥，但码点写法在审核时一眼能数清边界。
 */
export function stripControlChars(value) {
  const text = textValue(value);
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    out += char;
  }
  return out;
}

/** §4.4 C `name` 的取值规则：trim + 去控制字符；空 = 缺省。 */
export function normalizeSessionName(value) {
  return stripControlChars(textValue(value)).trim();
}

/**
 * 分支下拉的可选目标：树里所有「项目 × agent」分支 + 末位「未分类（不借枝）」（UI §1.5）。
 * 入参是冻结投影（§3.1），空 `project` 的会话本来就落在未分类，不再多列一条。
 */
export function branchOptionsOf(sessions, t = translateZh) {
  const translate = typeof t === 'function' ? t : translateZh;
  const options = [];
  const seen = new Set();
  for (const entry of Array.isArray(sessions) ? sessions : []) {
    if (entry === null || typeof entry !== 'object') continue;
    if (entry.state === 'closed' || entry.state === 'disconnected') continue;
    const project = textValue(entry.project);
    if (project === '') continue;
    const agent = textValue(entry.agent);
    const value = `${project}／${agent}`;
    if (seen.has(value)) continue;
    seen.add(value);
    options.push(Object.freeze({
      value,
      project,
      agent,
      label: agent === '' ? project : `${project}${translate('shellBranchSeparator')}${agent}`,
      uncategorized: false,
    }));
  }
  options.push(Object.freeze({
    value: '',
    project: '',
    agent: '',
    label: translate('treeUncategorized'),
    uncategorized: true,
  }));
  return Object.freeze(options);
}

/**
 * 默认借枝目标：选中会话 → 它所属分支；选中项目下第一个 agent → 该项目第一个 agent；
 * 都没有 → 未分类（UI §1.5）。`selection` 是树的当前选区，渲染层从 U25 树拿。
 */
/**
 * 树当前选中的分支：主机投影里的 `active` 就是被选中的那条会话（E12 同一面旗）。
 * 返回 `{project, agent}` 给 `defaultBranchOf`；没有选中会话时返回 null（退到未分类）。
 */
export function selectedBranchOf(sessions) {
  const active = Array.isArray(sessions)
    ? sessions.find((entry) => entry !== null && typeof entry === 'object' && entry.active === true)
    : null;
  if (active === null || typeof active !== 'object') return null;
  return {
    project: typeof active.project === 'string' ? active.project : '',
    agent: typeof active.agent === 'string' ? active.agent : '',
  };
}

export function defaultBranchOf(branches, selection = null) {
  const list = Array.isArray(branches) ? branches.filter((option) => option.uncategorized !== true) : [];
  const uncategorized = branches.find((option) => option.uncategorized === true) ?? null;
  const selected = selection !== null && typeof selection === 'object' ? selection : {};
  const project = textValue(selected.project);
  const agent = textValue(selected.agent);
  if (project !== '') {
    const exact = list.find((option) => option.project === project && option.agent === agent);
    if (exact !== undefined) return exact;
    const firstInProject = list.find((option) => option.project === project);
    if (firstInProject !== undefined) return firstInProject;
  }
  return uncategorized;
}

function parseBranchValue(value) {
  const text = textValue(value);
  if (text === '') return { project: '', agent: '' };
  const cut = text.indexOf('／');
  return cut < 0
    ? { project: text, agent: '' }
    : { project: text.slice(0, cut), agent: text.slice(cut + 1) };
}

/**
 * 设备区「连接」（UI §4.14）走同一条路径：不借枝、天然落未分类、`openedBy = human`。
 * 端口沿用设备行给的路径，波特率沿用上次使用的那一个。
 */
export function deviceConnectForm(device, lastUsed = {}) {
  const baudRate = Number.isInteger(Number(lastUsed.baudRate)) && Number(lastUsed.baudRate) > 0
    ? Number(lastUsed.baudRate)
    : DEFAULT_NEW_SESSION_FORM.baudRate;
  return {
    ...DEFAULT_NEW_SESSION_FORM,
    type: 'serial',
    project: '',
    agent: '',
    openedBy: 'human',
    path: textValue(device?.portPath),
    baudRate,
  };
}

function hostCharsetOk(value) {
  // 字符集与 `host/ssh-options` 同口径：主机名 / IPv4 / `[IPv6]`。这里只判形状，连不连得上归主机。
  return !/\s/.test(value) && /^[A-Za-z0-9._:[\]%-]+$/.test(value);
}

function userCharsetOk(value) {
  return !/\s/.test(value) && /^[A-Za-z0-9._@%+-]+$/.test(value);
}

function boolOf(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function intOf(value) {
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

/**
 * 表单校验（UI §4.4 的「校验」与「失败文案」两列）。返回 `fields` 而不是抛：弹层要把
 * 每条文案画在对应字段下面，一次给出所有问题比"改一条报一条"省一轮。
 *
 * 上下文 `context.ports` 是当前端口列表——「必须在检测到的端口列表内」只能靠它判。
 */
export function validateNewSession(form, context = {}) {
  const problems = {};
  const t = typeof context.t === 'function' ? context.t : translateZh;
  const source = form !== null && typeof form === 'object' ? form : DEFAULT_NEW_SESSION_FORM;
  if (source.type !== 'serial' && source.type !== 'ssh') problems.type = t('newSessionErrType');

  const name = normalizeSessionName(source.name);
  const nameLength = [...name].length;
  if (source.name !== '' && source.name !== null && source.name !== undefined && nameLength > NEW_SESSION_NAME_MAX) {
    problems.name = t('newSessionErrName');
  }

  if (source.type === 'serial') {
    const ports = Array.isArray(context.ports) ? context.ports : [];
    const path = textValue(source.path);
    const inList = ports.some((port) => textValue(port?.path) === path || textValue(port?.stableId) === path);
    if (path === '' || (ports.length > 0 && !inList)) problems.path = t('newSessionErrPort');
    if (!BAUD_RATES.includes(Number(source.baudRate))) problems.baudRate = t('newSessionErrBaudRate');
    const policy = source.presencePolicy === 'intermittent' ? 'intermittent' : 'strict';
    const stableId = stripControlChars(textValue(source.stableId)).trim();
    const stableLength = [...stableId].length;
    if (policy === 'intermittent' && (stableLength < 1 || stableLength > NEW_SESSION_STABLE_ID_MAX)) {
      problems.stableId = t('newSessionErrStableId');
    }
    const absence = intOf(source.absenceTimeoutMs);
    if (absence === null || absence < 0) problems.absenceTimeoutMs = t('newSessionErrAbsenceTimeout');
  }

  if (source.type === 'ssh') {
    const host = textValue(source.host).trim();
    if (host === '') problems.host = t('newSessionErrHost');
    else if ([...host].length > NEW_SESSION_HOST_MAX || !hostCharsetOk(host)) problems.host = t('newSessionErrHostFormat');
    const port = intOf(source.port);
    if (port === null || port < SSH_PORT_MIN || port > SSH_PORT_MAX) problems.port = t('newSessionErrPortNumber');
    const user = textValue(source.user).trim();
    if (user === '') problems.user = t('newSessionErrUser');
    else if ([...user].length > NEW_SESSION_USER_MAX || !userCharsetOk(user)) problems.user = t('newSessionErrUserFormat');
    // 身份文件只在 authMode=external 时条件必填（`managed` 的密钥由主机托管）。
    if (source.authMode === 'external' && textValue(source.identityFile).trim() === '' && textValue(source.profileId).trim() === '') {
      problems.identityFile = t('newSessionErrIdentityFile');
    }
  }

  return Object.freeze({
    ok: Object.keys(problems).length === 0,
    fields: Object.freeze(problems),
  });
}

/**
 * 表单 → `serial.open` 的 params（§4.4 C 的表，逐条；`project`/`agent` 不在表里）。
 *
 * 只发"打开本身"的词汇：`kind`/`origin`/`projectKey` 是 main 旧端点的说法，v2 动作层不认；
 * 可选字段留默认就不发，让主机用它自己的默认值——两端默认值各写一份时，多发的那个才是
 * 真正生效的那份。
 */
export function serialOpenParams(form) {
  const path = textValue(form.path);
  const policy = form.presencePolicy === 'intermittent' ? 'intermittent' : 'strict';
  const params = { path };
  const baudRate = intOf(form.baudRate);
  if (baudRate !== null) params.baudRate = baudRate;
  if (intOf(form.dataBits) !== null) params.dataBits = intOf(form.dataBits);
  if (textValue(form.parity) !== '') params.parity = textValue(form.parity);
  if (intOf(form.stopBits) !== null) params.stopBits = intOf(form.stopBits);
  if (textValue(form.flow) !== '') params.flow = textValue(form.flow);
  if (boolOf(form.rts)) params.rts = true;
  if (boolOf(form.dtr)) params.dtr = true;
  params.presencePolicy = policy;
  if (policy === 'intermittent') {
    const stableId = stripControlChars(textValue(form.stableId)).trim();
    if (stableId !== '') params.stableId = stableId;
    const absence = intOf(form.absenceTimeoutMs);
    if (absence !== null && absence > 0) params.absenceTimeoutMs = absence;
  }
  if (form.autoReconnect === true) params.autoReconnect = true;
  const name = normalizeSessionName(form.name);
  if (name !== '') params.name = name;
  return params;
}

/**
 * 表单 → `ssh.open` 的 params（§4.4 D）。空值一律不发：密码、身份文件、档案都是可选的，
 * 发一个空串等于告诉主机"用户明确要求空"，与"没给"是两回事。
 */
export function sshOpenParams(form) {
  const params = {};
  const host = textValue(form.host).trim();
  const user = textValue(form.user).trim();
  const port = intOf(form.port);
  if (host !== '') params.host = host;
  if (port !== null) params.port = port;
  if (user !== '') params.user = user;
  const profileId = textValue(form.profileId).trim();
  if (profileId !== '') params.profileId = profileId;
  const identityFile = textValue(form.identityFile).trim();
  if (identityFile !== '' && form.authMode !== 'managed') params.identityFile = identityFile;
  // Managed 密钥要一次口令 → `managedKey`；口令只在这一条请求里出现，不落内存、不回显。
  if (form.authMode === 'managed') {
    params.managedKey = true;
    if (textValue(form.password) !== '') params.password = textValue(form.password);
  } else if (form.authMode === 'legacy' && textValue(form.password) !== '') {
    params.password = textValue(form.password);
  }
  const name = normalizeSessionName(form.name);
  if (name !== '') params.name = name;
  return params;
}

/** 表单 → `{action, params}`。动作名来自冻结族表，参数名来自冻结参数表。 */
export function openRequestOf(form) {
  const source = form !== null && typeof form === 'object' ? form : DEFAULT_NEW_SESSION_FORM;
  const action = source.type === 'ssh' ? NEW_SESSION_ACTION.ssh : NEW_SESSION_ACTION.serial;
  const params = source.type === 'ssh' ? sshOpenParams(source) : serialOpenParams(source);
  return Object.freeze({ action, params: Object.freeze(params) });
}

/**
 * 乐观行（UI §9.1 pending 三件套 + §11.2 ②）：提交那一刻就进树。
 *
 * `id` 是**本地 opId**，不是会话 id——主机分配 id 之前壳没有第二个标识可用；事件到了由
 * 树按 id 覆盖，这面旗只负责"谁提出了它"（U31 的对账引擎照它清理）。
 *
 * opId 带单调序号（U26 L2）：同一端点连开两次是两次独立的新建，`setBranch`/`watch`/
 * `markReply` 都按 opId 定位，端点文字做 id 会互相覆盖。
 */
let optimisticEntrySeq = 0;

export function optimisticEntryOf(form, tree = [], t = translateZh) {
  const translate = typeof t === 'function' ? t : translateZh;
  const source = form !== null && typeof form === 'object' ? form : DEFAULT_NEW_SESSION_FORM;
  const project = textValue(source.project);
  const agent = textValue(source.agent);
  // 端点文字与 U25 §4.0.2 同形，免得同一个会话在树里出现两种写法。
  const endpointLabel = source.type === 'ssh'
    ? `${textValue(source.user).trim()}@${textValue(source.host).trim()}:${intOf(source.port) ?? SSH_DEFAULT_PORT}`
    : `${textValue(source.path)} · ${intOf(source.baudRate) ?? ''}`.trim();
  const name = normalizeSessionName(source.name) || fallbackNameOf(source, tree);
  optimisticEntrySeq += 1;
  return Object.freeze({
    type: 'optimistic-open',
    opId: `new:${optimisticEntrySeq}:${textValue(source.type)}:${endpointLabel}`,
    sessionType: source.type === 'ssh' ? 'ssh' : 'serial',
    name,
    project: project === '' ? NEW_SESSION_TEXT.uncategorized : project,
    agent,
    openedBy: 'human',
    state: 'opening',
    path: textValue(source.path),
    baudRate: intOf(source.baudRate) ?? 0,
    host: textValue(source.host).trim(),
    port: intOf(source.port) ?? SSH_DEFAULT_PORT,
    user: textValue(source.user).trim(),
    label: translate('treeSessionLabel', { endpoint: endpointLabel, name }),
    hint: '',
    reason: '',
    failed: false,
  });
}

/**
 * 兜底名只用于**乐观行**的显示（先画后确认，§9.1 第 1 条）。主机投影里的 `name` 永远有值
 * （§3.5），事件一到就整体覆盖它——所以这里算出来的文字不会出现在任何 RPC 里。
 * 口径与 §3.5 一致：`端点 + 空格 + # + 序号`，端点串口取 `path`、SSH 取 `user@host:port`。
 */
export function fallbackNameOf(form, tree = []) {
  const source = form !== null && typeof form === 'object' ? form : DEFAULT_NEW_SESSION_FORM;
  const endpointBase = source.type === 'ssh'
    ? `${textValue(source.user).trim()}@${textValue(source.host).trim()}:${intOf(source.port) ?? SSH_DEFAULT_PORT}`
    : textValue(source.path);
  const sameEndpoint = (Array.isArray(tree) ? tree : []).filter((entry) => {
    if (entry === null || typeof entry !== 'object') return false;
    if (textValue(entry.sessionType || 'serial') !== (source.type === 'ssh' ? 'ssh' : 'serial')) return false;
    if (source.type === 'ssh') {
      return textValue(entry.host) === textValue(source.host).trim()
        && textValue(entry.user) === textValue(source.user).trim()
        && (intOf(entry.port) ?? SSH_DEFAULT_PORT) === (intOf(source.port) ?? SSH_DEFAULT_PORT);
    }
    return textValue(entry.path) === endpointBase;
  }).length;
  return `${endpointBase} #${sameEndpoint + 1}`;
}

// ---------------------------------------------------------------------------
// 提交与乐观记录
// ---------------------------------------------------------------------------

/**
 * 提交一次新建。**只有一条失败路径**：校验失败（`reason='validation'`，不发请求）与
 * 回执 `ok:false`（`reason='rpc'`）。回执成功就返回主机的 `{session}`，由调用方把乐观行
 * 换成真行；15s 计时器不在这里——它只会点亮提示（见 `createNewSessionController`）。
 */
export async function commitNewSession(connection, form, context = {}) {
  const validated = validateNewSession(form, context);
  if (!validated.ok) return Object.freeze({ ok: false, reason: 'validation', fields: validated.fields });
  if (connection === null || typeof connection !== 'object' || typeof connection.rpc !== 'function') {
    throw new TypeError('commitNewSession needs the renderer-to-host connection seam');
  }
  const request = openRequestOf(form);
  let result;
  try {
    result = await connection.rpc(request.action, { ...request.params });
  } catch (error) {
    const message = error !== null && typeof error === 'object' && typeof error.message === 'string'
      ? error.message
      : String(error);
    return Object.freeze({ ok: false, reason: 'rpc', action: request.action, params: request.params,
      error: Object.freeze({ code: 'connection/rpc-failed', message }) });
  }
  if (result === null || typeof result !== 'object' || result.ok !== true) {
    const error = result !== null && typeof result === 'object' && result.error !== null && typeof result.error === 'object'
      ? result.error
      : {};
    return Object.freeze({
      ok: false,
      reason: 'rpc',
      action: request.action,
      params: request.params,
      error: Object.freeze({
        code: textValue(error.code) || 'session/open-failed',
        message: typeof error.message === 'string' ? error.message : '',
      }),
    });
  }
  const value = result.value !== null && typeof result.value === 'object' ? result.value : {};
  return Object.freeze({
    ok: true,
    reason: '',
    action: request.action,
    params: request.params,
    session: value.session !== null && typeof value.session === 'object' ? value.session : null,
  });
}

/** §6.1 第 4 条：错误码与原始消息原样附加，`code · message`。 */
export function errorLineOf(error) {
  if (error === null || typeof error !== 'object') return '';
  const code = textValue(error.code);
  const message = typeof error.message === 'string' ? error.message : '';
  if (code === '') return message;
  return message === '' ? code : `${code} · ${message}`;
}

/** 计时器由装配处注入（测试里换成手动推进的假表）；不注入就是页面上的那两个。 */
function scheduleOf(options) {
  // U36 缺陷 B4：不能把 `setTimeout` 本体塞进对象再以 `schedule.set(...)` 调——浏览器里
  // 定时器方法脱离 `window` 调用会抛 `Illegal invocation`（Node 的测试替身不检查这一点）。
  // 注入的假计时器同样要走闭包，保留 `options` 的 `this`。
  const set = typeof options?.setTimeout === 'function'
    ? (callback, ms, ...rest) => options.setTimeout(callback, ms, ...rest)
    : (callback, ms) => setTimeout(callback, ms);
  const clear = typeof options?.clearTimeout === 'function'
    ? (handle) => options.clearTimeout(handle)
    : (handle) => clearTimeout(handle);
  return { set, clear };
}

/**
 * 弹层的纯逻辑：一份表单草稿 + 乐观行记录。不订阅事件、不持有树的副本——树仍然只由
 * U25 的 `applyTreeFrame` 改，这里只把"我提出了哪一行"记下来给装配处插进去。
 *
 * 计时器语义（UI §9.2）：到 15s 只把 `hint` 点亮成「仍在打开…」，`state` 保持 `opening`，
 * `failed` 恒为 false。转错只能由 `markReply(id, {state:'error'})` 触发。
 */
export function createNewSessionController(connection, options = {}) {
  const schedule = scheduleOf(options);
  const t = typeof options.t === 'function' ? options.t : translateZh;
  let snapshot = Object.freeze({
    open: false,
    submitting: false,
    // U26 L1：高级折叠项的真实开关（数据位/校验/停止位/流控/RTS/DTR），默认收起。
    advanced: false,
    form: DEFAULT_NEW_SESSION_FORM,
    drafts: Object.freeze({ serial: Object.freeze(draftSubsetOf(DEFAULT_NEW_SESSION_FORM, SERIAL_DRAFT_KEYS)), ssh: Object.freeze(draftSubsetOf(DEFAULT_NEW_SESSION_FORM, SSH_DRAFT_KEYS)) }),
    branches: Object.freeze(branchOptionsOf([], t)),
    tree: Object.freeze([]),
    fields: Object.freeze({}),
    error: null,
    errorLine: '',
    optimistic: Object.freeze([]),
  });
  const listeners = new Set();
  const timers = new Map();

  const publish = (patch) => {
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // A failing subscriber must not break the next keystroke.
      }
    }
  };

  /**
   * 切换类型（UI §4.4「已填值按类型分别保留」）：先把当前这一侧收进它自己的草稿，
   * 再把另一侧上次的值摊回主表单。名称是两边共用的 §3.5 字段，不跟着切。
   */
  const applyType = (type) => {
    const key = type === 'ssh' ? 'ssh' : 'serial';
    const form = snapshot.form;
    const values = formValuesOf(form);
    const current = form.type === 'ssh' ? 'ssh' : (form.type === 'serial' ? 'serial' : null);
    const drafts = current === null
      ? snapshot.drafts
      : { ...snapshot.drafts, [current]: Object.freeze(values) };
    // 切到哪一侧，就摊那一侧的草稿；**源侧独有的键**一律回到默认——`baudRate` 这类字段
    // 在默认表单里与前一侧同形，不清掉就会把串口的波特率带进 SSH（§4.4「已填值按类型分别保留」）。
    const fromSideKeys = key === 'ssh' ? SERIAL_DRAFT_KEYS : SSH_DRAFT_KEYS;
    const next = { ...values, ...sharedFieldsOf(form), ...drafts[key] };
    for (const stale of fromSideKeys) next[stale] = DEFAULT_NEW_SESSION_FORM[stale];
    next.type = key;
    return { form: Object.freeze(formValuesOf(next)), drafts };
  };

  const setFieldPublished = (key, value) => {
    const name = textValue(key);
    if (name === '') return snapshot.form;
    const form = { ...formValuesOf(snapshot.form), [name]: value };
    // 草稿收进的是**改之前**那一侧：`setType` 先切了类型，`path` 的第一次编辑不能把它
    // 记进 SSH 的草稿里（否则切回来时串口的默认值被 SSH 那一份盖掉）。
    const side = snapshot.form.type === 'ssh' ? 'ssh' : 'serial';
    const fields = { ...snapshot.fields };
    delete fields[name];
    // 草稿是**这一侧的全部表单值**（含默认），不只是被改的那个键：只收被改过的键，切回来时
    // 默认值仍会从上一侧的表单里漏进来。
    publish({
      form: Object.freeze(form),
      drafts: snapshot.form.type === '' ? snapshot.drafts : { ...snapshot.drafts, [side]: Object.freeze(form) },
      fields: Object.freeze(fields),
    });
    return form;
  };

  const controller = {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** 打开弹层：分支默认取树当前选区（UI §1.5）；无分支时只剩未分类。 */
    open(context = {}) {
      const tree = Array.isArray(context.tree) ? context.tree : [];
      const branches = branchOptionsOf(tree, t);
      // U26 L5.2：借枝预选按 {project, agent} 二元组匹配（项目名里含全角斜杠也不会失配）；
      // 旧的字符串写法（`项目／agent`，半角也认）继续收，免得两个调用方各记一种口径。
      const preselectTuple = context.preselect !== null && typeof context.preselect === 'object'
        ? { project: textValue(context.preselect.project), agent: textValue(context.preselect.agent) }
        : null;
      const preselect = preselectTuple !== null
        ? branches.find((option) => option.project === preselectTuple.project && option.agent === preselectTuple.agent)
        : context.preselect !== undefined && context.preselect !== null
          ? branches.find((option) => option.value === textValue(context.preselect)
            || option.value.replace('／', '/') === textValue(context.preselect))
          : undefined;
      const chosen = preselect ?? defaultBranchOf(branches, context.selection ?? null);
      const project = chosen !== undefined && !chosen.uncategorized ? chosen.project : '';
      const agent = chosen !== undefined && !chosen.uncategorized ? chosen.agent : '';
      const lastUsed = context.lastUsed !== null && typeof context.lastUsed === 'object' ? context.lastUsed : {};
      const form = {
        ...DEFAULT_NEW_SESSION_FORM,
        project,
        agent,
        baudRate: Number.isInteger(lastUsed.baudRate) && lastUsed.baudRate > 0 ? lastUsed.baudRate : DEFAULT_NEW_SESSION_FORM.baudRate,
        path: textValue(lastUsed.path),
        port: String(SSH_DEFAULT_PORT),
      };
      publish({
        open: true,
        submitting: false,
        // 每次打开高级项都回到收起（U26 L1）：上一轮的展开不跨轮记忆。
        advanced: false,
        tree,
        branches,
        form,
        // 每次打开都从两侧默认草稿重来：取消即丢弃，不记忆上一轮的草稿（UI §2 F4 第 7 步）。
        drafts: Object.freeze({
          serial: Object.freeze(draftSubsetOf(form, SERIAL_DRAFT_KEYS)),
          ssh: Object.freeze(draftSubsetOf(form, SSH_DRAFT_KEYS)),
        }),
        fields: Object.freeze({}),
        error: null,
        errorLine: '',
      });
      return snapshot;
    },

    close() {
      publish({ open: false, submitting: false, fields: Object.freeze({}), error: null, errorLine: '' });
    },

    /** 设备区「连接」（UI §4.14）：同一路径，落未分类，`openedBy = human`。弹层不打开——F4 的借枝目标对它没有意义，直接落乐观行。 */
    openDevice(device, lastUsed = {}) {
      const form = deviceConnectForm(device, lastUsed);
      const entry = optimisticEntryOf(form, snapshot.tree, t);
      controller.watch(entry.opId);
      publish({
        form: { ...DEFAULT_NEW_SESSION_FORM, ...form },
        optimistic: Object.freeze([...snapshot.optimistic, entry]),
      });
      return { form, entry };
    },

    setType(type) {
      const next = applyType(type);
      publish({ form: next.form, drafts: next.drafts, fields: Object.freeze({}), error: null, errorLine: '' });
      return next.form;
    },

    /** 分支不参与连接参数（UI §4.4「切换分支」），所以这里不清空已填字段。 */
    setBranch(value) {
      const branch = parseBranchValue(value);
      publish({ form: Object.freeze({ ...formValuesOf(snapshot.form), project: branch.project, agent: branch.agent }) });
    },

    /** 高级折叠项开关（U26 L1）：只翻可见性，不碰表单值——默认值仍是 8/N/1/none。 */
    toggleAdvanced() {
      publish({ advanced: snapshot.advanced !== true });
      return snapshot.advanced;
    },

    setField(key, value) {
      return setFieldPublished(key, value);
    },

    /**
     * 点「创建」：校验 → 先落乐观行（返回给装配处插进树）→ 发请求。成功返回主机的
     * `{session}`；失败把 `code · message` 留在弹层里，**弹层不关**。
     */
    async submit(context = {}) {
      if (snapshot.submitting) return Object.freeze({ ok: false, reason: 'busy' });
      if (snapshot.open !== true) return Object.freeze({ ok: false, reason: 'closed' });
      const form = snapshot.form;
      const validated = validateNewSession(form, { ...context, t });
      if (!validated.ok) {
        publish({ fields: validated.fields, error: null, errorLine: '' });
        return Object.freeze({ ok: false, reason: 'validation', fields: validated.fields });
      }
      const entry = optimisticEntryOf(form, snapshot.tree, t);
      publish({ submitting: true, fields: Object.freeze({}), error: null, errorLine: '', optimistic: Object.freeze([...snapshot.optimistic, entry]) });
      controller.watch(entry.opId);
      const result = await commitNewSession(connection, form, { ...context, t });
      if (result.ok) {
        publish({ open: false, submitting: false });
        return Object.freeze({ ok: true, reason: '', entry, session: result.session });
      }
      if (result.reason === 'validation') {
        publish({ submitting: false, fields: result.fields });
        return result;
      }
      // 弹层不关：字段解禁，错误条在顶部（UI §4.4 状态「提交失败」）。
      publish({
        submitting: false,
        error: result.error,
        errorLine: errorLineOf(result.error),
        optimistic: snapshot.optimistic.map((row) => (row.opId === entry.opId
          ? Object.freeze({ ...row, state: 'error', failed: true, hint: '', reason: errorLineOf(result.error) })
          : row)),
      });
      controller.settle(entry.opId);
      return Object.freeze({ ok: false, reason: 'rpc', entry, error: result.error, errorLine: errorLineOf(result.error) });
    },

    /** 15s：只点亮提示，不改状态（UI §9.2「15s 仅提示『仍在打开…』，不判失败」）。 */
    watch(opId) {
      const scheduleOptions = schedule;
      const timer = scheduleOptions.set(() => {
        timers.delete(opId);
        const next = snapshot.optimistic.map((row) => (row.opId === opId && row.state === 'opening'
          ? Object.freeze({ ...row, hint: t('newSessionOpeningNote') })
          : row));
        if (next.some((row, index) => row !== snapshot.optimistic[index])) publish({ optimistic: Object.freeze(next) });
      }, NEW_SESSION_OPEN_HINT_MS);
      timers.set(opId, timer);
      return timer;
    },

    settle(opId) {
      const timer = timers.get(opId);
      if (timer !== undefined) schedule.clear(timer);
      timers.delete(opId);
    },

    /** 宿主回执 / `session.opened` 事件到了：清 pending，提示消失。id 不认就忽略（幂等）。 */
    markReply(opId, reply = {}) {
      const state = textValue(reply.state);
      controller.settle(opId);
      const next = snapshot.optimistic.map((row) => {
        if (row.opId !== opId) return row;
        if (state === 'error') {
          const reason = errorLineOf(reply.error ?? { code: reply.code, message: reply.message }) || textValue(reply.reason);
          return Object.freeze({ ...row, state: 'error', failed: true, hint: '', reason });
        }
        return Object.freeze({ ...row, state: 'open', failed: false, hint: '', reason: '' });
      });
      publish({ optimistic: Object.freeze(next) });
      return next.find((row) => row.opId === opId) ?? null;
    },

    dispose() {
      for (const timer of timers.values()) schedule.clear(timer);
      timers.clear();
      listeners.clear();
    },
  };

  return controller;
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

const SHEET_STYLE = Object.freeze({
  overlay: { position: 'fixed', inset: '0', background: 'rgba(0,0,0,.45)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '12vh', zIndex: '40' },
  card: { width: '480px', maxHeight: '72vh', display: 'flex', flexDirection: 'column', background: 'var(--sh-bg-2)', color: 'var(--sh-text-1)', border: '.5px solid var(--sh-border-2)', borderRadius: '16px', boxShadow: 'var(--sh-shadow-2)', font: 'var(--sh-font-13)' },
  head: { display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 16px', borderBottom: '.5px solid var(--sh-border-1)' },
  body: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 16px', overflow: 'auto', minHeight: '0' },
  row: { display: 'grid', gridTemplateColumns: '96px 1fr', alignItems: 'center', gap: '8px' },
  label: { color: 'var(--sh-text-2)', font: 'var(--sh-font-12)' },
  input: { height: '28px', padding: '0 8px', borderRadius: '6px', border: '.5px solid var(--sh-border-2)', background: 'var(--sh-bg-1)', color: 'var(--sh-text-1)', font: 'inherit' },
  inputInvalid: { borderColor: 'var(--sh-danger)' },
  fieldError: { color: 'var(--sh-danger)', font: 'var(--sh-font-12)' },
  banner: { padding: '8px 10px', borderRadius: '8px', background: 'var(--sh-bg-1)', boxShadow: 'inset 2px 0 0 var(--sh-danger)', color: 'var(--sh-text-1)', font: 'var(--sh-font-12)' },
  typeCard: { flex: '1', minHeight: '48px', borderRadius: '8px', border: '.5px solid var(--sh-border-2)', background: 'var(--sh-bg-1)', color: 'var(--sh-text-1)', cursor: 'pointer', font: 'inherit' },
  typeCardOn: { borderColor: 'var(--sh-accent)', boxShadow: 'inset 0 0 0 1px var(--sh-accent)' },
  foot: { display: 'flex', justifyContent: 'flex-end', gap: '8px', padding: '12px 16px', borderTop: '.5px solid var(--sh-border-1)' },
});

function fieldRow(h, { key, label, control, error }) {
  return h('div', { key: `f:${key}`, className: 'sh-field', 'data-sh-new-field': key },
    h('label', { key: 'l', style: SHEET_STYLE.label, htmlFor: `sh-new-${key}` }, label),
    h('div', { key: 'c', style: { display: 'grid', gap: '2px' } },
      control,
      error ? h('span', { key: 'e', className: 'sh-field-error', style: SHEET_STYLE.fieldError, 'data-sh-new-field-error': key }, error) : null,
    ),
  );
}

function inputOf(h, snapshot, actions, key, extra = {}) {
  const invalid = snapshot.fields[key] !== undefined;
  return h('input', {
    key,
    id: `sh-new-${key}`,
    className: 'sh-input',
    style: { ...SHEET_STYLE.input, ...(invalid ? SHEET_STYLE.inputInvalid : {}) },
    value: snapshot.form[key] ?? '',
    disabled: snapshot.submitting === true,
    'data-sh-new-input': key,
    onChange: (event) => actions.setField(key, event?.target?.value ?? ''),
    ...extra,
  });
}

function selectOf(h, snapshot, actions, key, options, extra = {}) {
  const invalid = snapshot.fields[key] !== undefined;
  return h('select', {
    key,
    id: `sh-new-${key}`,
    className: 'sh-select',
    style: { ...SHEET_STYLE.input, ...(invalid ? SHEET_STYLE.inputInvalid : {}) },
    value: String(snapshot.form[key] ?? ''),
    disabled: snapshot.submitting === true,
    'data-sh-new-select': key,
    onChange: (event) => actions.setField(key, event?.target?.value ?? ''),
    ...extra,
  }, ...options.map((option) => h('option', { key: String(option.value), value: String(option.value) }, option.label)));
}

/** 分支下拉：`项目 ／ agent` 列表 + 末位「未分类（不借枝）」（UI §1.5）。 */
function branchValueOf(form) {
  return form.project === '' ? '' : `${form.project}／${form.agent}`;
}

/** 布尔开关（RTS/DTR，§4.4 C）：值走 boolOf，change 带回 target.checked。 */
function checkboxOf(h, snapshot, actions, key) {
  return h('input', {
    key,
    id: `sh-new-${key}`,
    type: 'checkbox',
    className: 'sh-checkbox',
    checked: snapshot.form[key] === true,
    disabled: snapshot.submitting === true,
    'data-sh-new-checkbox': key,
    onChange: (event) => actions.setField(key, event?.target?.checked === true),
  });
}

function renderSerialForm(h, snapshot, actions, context) {
  const t = typeof context.t === 'function' ? context.t : translateZh;
  const ports = Array.isArray(context.ports) ? context.ports : [];
  const form = snapshot.form;
  const advancedOpen = snapshot.advanced === true;
  const portOptions = [
    { value: '', label: ports.length === 0 ? t('newSessionPortNone') : t('newSessionErrPort') },
    ...ports.map((port) => ({
      value: textValue(port.path),
      // 端口 select 显示「COM3 · CH340」（UI §4.4 步骤 2 图）。
      label: `${textValue(port.path)} · ${textValue(port.manufacturer) || textValue(port.name)}`.trim(),
      disabled: port.inUse === true,
    })),
  ];
  const absenceOptions = NEW_SESSION_ABSENCE_TIMEOUTS.map((item) => ({
    value: item.value,
    label: item.value === 0
      ? t('newSessionAbsenceInfinite')
      : (item.value < 60_000
        ? t('newSessionSeconds', { seconds: item.value / 1000 })
        : t('newSessionMinutes', { minutes: item.value / 60_000 })),
  }));
  const rows = [
    fieldRow(h, {
      key: 'path',
      label: t('portLabel'),
      error: snapshot.fields.path,
      control: h('div', { key: 'p', style: { display: 'flex', gap: '6px' } },
        selectOf(h, snapshot, actions, 'path', portOptions),
        h('button', {
          key: 'refresh',
          type: 'button',
          className: 'sh-icon-btn',
          title: t('refreshPorts'),
          'aria-label': t('refreshPorts'),
          'data-sh-new-action': 'refresh-ports',
          disabled: snapshot.submitting === true,
          onClick: () => actions.refreshPorts(),
        }, '⟳'),
      ),
    }),
    fieldRow(h, {
      key: 'baudRate',
      label: t('baudRate'),
      error: snapshot.fields.baudRate,
      control: selectOf(h, snapshot, actions, 'baudRate', BAUD_RATES.map((rate) => ({ value: rate, label: String(rate) }))),
    }),
    fieldRow(h, {
      key: 'presencePolicy',
      label: t('presencePolicy'),
      error: snapshot.fields.stableId,
      control: selectOf(h, snapshot, actions, 'presencePolicy', [
        { value: 'strict', label: t('presenceStrict') },
        { value: 'intermittent', label: t('presenceIntermittent') },
      ]),
    }),
    form.presencePolicy === 'intermittent'
      ? fieldRow(h, {
        key: 'stableId',
        label: t('presenceStableId'),
        error: snapshot.fields.stableId,
        control: inputOf(h, snapshot, actions, 'stableId'),
      })
      : null,
    form.presencePolicy === 'intermittent'
      ? fieldRow(h, {
        key: 'absenceTimeoutMs',
        label: t('newSessionAbsenceTimeout'),
        error: snapshot.fields.absenceTimeoutMs,
        control: selectOf(h, snapshot, actions, 'absenceTimeoutMs', absenceOptions),
      })
      : null,
  ];
  // 高级项默认折叠（UI §4.4「高级展开」：避免首屏噪声）。RTS/DTR 是开关（boolOf 收值）。
  const advanced = advancedOpen
    ? [
      fieldRow(h, { key: 'dataBits', label: t('dataBits'), control: selectOf(h, snapshot, actions, 'dataBits', [5, 6, 7, 8].map((n) => ({ value: n, label: String(n) }))) }),
      fieldRow(h, { key: 'parity', label: t('newSessionParity'), control: selectOf(h, snapshot, actions, 'parity', ['none', 'even', 'odd'].map((v) => ({ value: v, label: v }))) }),
      fieldRow(h, { key: 'stopBits', label: t('stopBits'), control: selectOf(h, snapshot, actions, 'stopBits', [1, 2].map((n) => ({ value: n, label: String(n) }))) }),
      fieldRow(h, { key: 'flow', label: t('flowControl'), control: selectOf(h, snapshot, actions, 'flow', ['none', 'rtscts'].map((v) => ({ value: v, label: v }))) }),
      fieldRow(h, { key: 'rts', label: 'RTS', control: checkboxOf(h, snapshot, actions, 'rts') }),
      fieldRow(h, { key: 'dtr', label: 'DTR', control: checkboxOf(h, snapshot, actions, 'dtr') }),
    ]
    : [];
  return h('div', { key: 'serial', style: { display: 'grid', gap: '10px' } },
    ...rows.filter((row) => row !== null),
    h('button', {
      key: 'advanced',
      type: 'button',
      className: 'sh-new-advanced',
      style: { justifySelf: 'start', border: 'none', background: 'transparent', color: 'var(--sh-text-3)', cursor: 'pointer', font: 'var(--sh-font-12)' },
      'aria-expanded': advancedOpen ? 'true' : 'false',
      'data-sh-new-action': 'toggle-advanced',
      onClick: () => actions.toggleAdvanced(),
    }, `${advancedOpen ? '▾' : '▸'} ${t('newSessionAdvanced')}`),
    ...advanced,
  );
}

function renderSshForm(h, snapshot, actions, context) {
  const t = typeof context.t === 'function' ? context.t : translateZh;
  const profiles = Array.isArray(context.profiles) ? context.profiles : [];
  const profileOptions = [
    { value: '', label: t('newSessionProfileNew') },
    ...profiles.map((profile) => ({ value: textValue(profile.id), label: textValue(profile.alias) || textValue(profile.host) })),
  ];
  return h('div', { key: 'ssh', style: { display: 'grid', gap: '10px' } },
    fieldRow(h, { key: 'profileId', label: t('newSessionSshProfile'), control: selectOf(h, snapshot, actions, 'profileId', profileOptions) }),
    fieldRow(h, { key: 'host', label: t('sshHost'), error: snapshot.fields.host, control: inputOf(h, snapshot, actions, 'host') }),
    fieldRow(h, { key: 'port', label: t('sshPort'), error: snapshot.fields.port, control: inputOf(h, snapshot, actions, 'port', { inputMode: 'numeric' }) }),
    fieldRow(h, { key: 'user', label: t('sshUser'), error: snapshot.fields.user, control: inputOf(h, snapshot, actions, 'user') }),
    fieldRow(h, {
      key: 'authMode',
      label: t('sshAuthMode'),
      control: selectOf(h, snapshot, actions, 'authMode', [
        { value: 'managed', label: t('sshAuthManaged') },
        { value: 'external', label: t('sshAuthExternal') },
        { value: 'legacy', label: t('sshAuthLegacy') },
      ]),
    }),
    snapshot.form.authMode === 'managed'
      ? fieldRow(h, { key: 'password', label: t('newSessionPasswordOnce'), control: inputOf(h, snapshot, actions, 'password', { type: 'password' }) })
      : fieldRow(h, { key: 'identityFile', label: t('sshIdentityFile'), error: snapshot.fields.identityFile, control: inputOf(h, snapshot, actions, 'identityFile') }),
  );
}

/**
 * 画弹层（UI §4.4：480px、距顶 12vh、sticky 分支行、步骤 1 二选一、步骤 2 表单）。
 *
 * `h` 由装配处注入（壳里是 `panel.js` 的 `React.createElement` 包装）；不注入时用一个
 * 最小的元素字面量——测试里读树就是读这份数据，不碰 DOM。
 */
export function renderNewSessionSheet(snapshot, context = {}) {
  const h = typeof context.h === 'function'
    ? context.h
    : (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } });
  const actions = context.actions !== null && typeof context.actions === 'object'
    ? context.actions
    : {
      setField: () => {},
      setBranch: () => {},
      setType: () => {},
      create: () => {},
      cancel: () => {},
      refreshPorts: () => {},
      toggleAdvanced: () => {},
    };
  const form = snapshot.form ?? DEFAULT_NEW_SESSION_FORM;
  const t = typeof context.t === 'function' ? context.t : translateZh;
  const formContext = { ...context, t };
  const branches = Array.isArray(snapshot.branches) ? snapshot.branches : branchOptionsOf([], t);
  const typeCards = [
    { type: 'serial', label: t('newSessionTypeSerial') },
    { type: 'ssh', label: t('newSessionTypeSsh') },
  ].map((card) => h('button', {
    key: card.type,
    type: 'button',
    className: `sh-new-type${form.type === card.type ? ' sh-new-type-on' : ''}`,
    style: { ...SHEET_STYLE.typeCard, ...(form.type === card.type ? SHEET_STYLE.typeCardOn : {}) },
    'aria-pressed': form.type === card.type ? 'true' : 'false',
    'data-sh-new-type': card.type,
    disabled: snapshot.submitting === true,
    onClick: () => actions.setType(card.type),
  }, `▣ ${card.label}`));

  const body = [
    h('div', { key: 'branch', style: SHEET_STYLE.row, className: 'sh-new-branch-row' },
      h('span', { key: 'l', style: SHEET_STYLE.label }, t('newSessionBranch')),
      h('div', { key: 'c' },
        h('select', {
          key: 's',
          id: 'sh-new-branch',
          className: 'sh-select',
          style: SHEET_STYLE.input,
          value: branchValueOf(form),
          disabled: snapshot.submitting === true,
          'data-sh-new-branch': 'true',
          onChange: (event) => actions.setBranch(event?.target?.value ?? ''),
        }, ...branches.map((option) => h('option', { key: option.value || 'uncategorized', value: option.value }, option.label))),
      ),
    ),
    h('div', { key: 'types', style: { display: 'flex', gap: '8px' } }, ...typeCards),
  ];
  if (snapshot.errorLine !== '' && typeof snapshot.errorLine === 'string') {
    body.push(h('div', {
      key: 'error',
      className: 'sh-new-error',
      role: 'alert',
      style: SHEET_STYLE.banner,
      'data-sh-new-error': 'true',
    }, snapshot.errorLine));
  }
  if (form.type === 'serial') body.push(renderSerialForm(h, snapshot, actions, formContext));
  else if (form.type === 'ssh') body.push(renderSshForm(h, snapshot, actions, formContext));

  // 名称（可选）两边都有；位置固定在表单末尾，避免切换类型时跳位。
  body.push(fieldRow(h, {
    key: 'name',
    label: t('newSessionNameOptional'),
    error: snapshot.fields.name,
    control: inputOf(h, snapshot, actions, 'name', { maxLength: NEW_SESSION_NAME_MAX }),
  }));

  return h('div', {
    className: 'sh-sheet-overlay sh-new-overlay',
    'data-sh-new-sheet': 'true',
    // U36 K7：C15 弹层外壳——fixed 遮罩 + 480px 卡片、距顶 12vh（§4.4）。这行原来漏了，
    // 于是 P3 只是 workspace 里的一个页内块（首轮评审 K7）。
    style: SHEET_STYLE.overlay,
    onKeyDown: (event) => {
      if (event?.key === 'Escape') actions.cancel();
    },
  },
    h('div', { key: 'card', className: 'sh-dialog', role: 'dialog', 'aria-label': t('newSessionTitle'), style: SHEET_STYLE.card },
      h('div', { key: 'head', style: SHEET_STYLE.head }, h('span', { key: 't' }, t('newSessionTitle'))),
      h('div', { key: 'body', style: SHEET_STYLE.body }, ...body),
      h('div', { key: 'foot', style: SHEET_STYLE.foot },
        h('button', {
          key: 'cancel',
          type: 'button',
          className: 'sh-btn',
          'data-sh-new-action': 'cancel',
          disabled: snapshot.submitting === true,
          onClick: () => actions.cancel(),
        }, t('cancel')),
        h('button', {
          key: 'create',
          type: 'button',
          className: 'sh-btn sh-btn-primary',
          'data-sh-new-action': 'create',
          disabled: snapshot.submitting === true || form.type === '',
          onClick: () => actions.create(),
        }, snapshot.submitting === true ? t('newSessionCreating') : t('newSessionCreateAction')),
      ),
    ),
  );
}
