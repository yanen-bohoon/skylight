/**
 * 守卫命中的主机级审计挂钩（§4.4 D 守卫边界 / §6 守卫行）。
 *
 * 判命令只有一处：`SshTerminalSession` 过 `host/ssh-command-guard.js`。动作层既不复制
 * 规则表，也不提前判命令；它只在守卫已经落下结论之后读会话记下的那一条，把
 * 「规则名 + 命中命令摘要 + actor」补进 `host-audit.json`（U11）。
 *
 * 命中命令进审计时不留明文：`details.command` 在 `host/host-audit.js` 的白名单里只会
 * 换成「长度 + sha256 前 12 位」，所以这里整条交过去也写不进文件。
 */

import { GLOBAL_SCOPE, resolveProjectKey } from './project-scope.js';

export const GUARD_BLOCKED_CODE = 'terminal/command-blocked';

/** 与 `ssh-terminal-session.js` 的 blocked 错误同一句提示（给能跑这条命令的人类）。 */
export const GUARD_HINT = 'The human can run this command in the same terminal.';

/** 会话已记下的守卫命中条数（没有这个读数口的会话按 0 算）。 */
export function guardNoticeCount(session) {
  if (typeof session?.getBlockedNotices !== 'function') return 0;
  try {
    const notices = session.getBlockedNotices();
    return Array.isArray(notices) ? notices.length : 0;
  } catch {
    return 0;
  }
}

/**
 * 本次动作开始前的命中游标。
 *
 * 生产路径取会话的**单调序号**（`getBlockedNoticeSeq()`，环裁剪不回退）；只有没有这个
 * 读数口的测试桩才退回环长度——那种桩的 notices 一旦到 20 条就判不出增量了。
 */
export function guardNoticeMark(session) {
  if (typeof session?.getBlockedNoticeSeq === 'function') {
    try {
      const seq = session.getBlockedNoticeSeq();
      if (Number.isInteger(seq) && seq >= 0) return { seq, count: null };
    } catch {
      // 读数口自己抛错时按"没有序号口"处理，与旧桩同口径。
    }
  }
  return { seq: null, count: guardNoticeCount(session) };
}

/**
 * 本次动作期间新增的守卫命中那条规则；没有就 `null`。
 *
 * `ssh.exec` 的写会被会话折成取消（守卫清半行会先发 Ctrl+C），错误码不是
 * `terminal/command-blocked`；守卫在自己迁移点记下的 notice 是"这是被拦"的唯一
 * 事实来源，所以动作层读它，而不是另判一遍命令。
 *
 * 增量按序号判，不按环长度：`#blockedNotices` 满 20 条后长度恒为 20，用它判增量会让
 * 第 21 次起的命中读成"没命中"（§4.4 D 守卫边界）。
 */
export function guardBlockAfter(session, before) {
  if (typeof session?.getBlockedNotices !== 'function') return null;
  let notices;
  try {
    notices = session.getBlockedNotices();
  } catch {
    return null;
  }
  if (!Array.isArray(notices) || notices.length === 0) return null;
  const current = guardNoticeMark(session);
  const advanced = current.seq === null
    ? notices.length > (Number.isInteger(before?.count) ? before.count : 0)
    : Number.isInteger(before?.seq) && current.seq > before.seq;
  if (!advanced) return null;
  const rule = notices[notices.length - 1]?.rule;
  return rule !== null && typeof rule === 'object' && typeof rule.id === 'string' && rule.id !== ''
    ? rule
    : null;
}

/**
 * 写一行守卫审计。审计写失败不改变动作结果（`recordBestEffort` 的约定）；
 * 命令、规则名、命令摘要由 `details` 白名单收窄，键集不在这里另写一份。
 */
export async function recordGuardBlock(ctx, { action, sessionId, rule, command }) {
  if (rule === null || typeof rule !== 'object' || typeof rule.id !== 'string' || rule.id === '') return null;
  const audit = ctx?.services?.audit;
  if (audit === null || typeof audit?.recordBestEffort !== 'function') return null;
  const display = ctx.client !== null && typeof ctx.client === 'object' ? ctx.client : {};
  return audit.recordBestEffort({
    client: {
      // F1：actor 来自验证后的身份，展示用 name/pid 仍可来自请求体。
      kind: ctx.identity.kind,
      pid: Number.isInteger(display.pid) ? display.pid : process.pid,
      ...typeof display.name === 'string' && display.name.trim() !== '' ? { name: display.name } : {},
    },
    sessionId,
    sessionType: 'ssh',
    ...(guardAuditProject(ctx, sessionId) === null ? {} : { project: guardAuditProject(ctx, sessionId) }),
    action,
    outcome: 'blocked',
    code: GUARD_BLOCKED_CODE,
    details: { rule: rule.id, usage: rule.usage, command },
  });
}

function guardAuditProject(ctx, sessionId) {
  const direct = ctx?.scope?.projectKey ?? ctx?.params?.projectKey ?? null;
  if (typeof direct === 'string' && direct.trim() !== '' && direct.trim() !== 'uncategorized') {
    try { return resolveProjectKey(direct); } catch { /* 试会话归属 */ }
  }
  try {
    const listed = ctx?.services?.sessions?.listSessions?.({ scope: GLOBAL_SCOPE });
    const found = Array.isArray(listed) ? listed.find((item) => item?.id === sessionId) : null;
    const project = found?.project ?? found?.projectKey ?? null;
    if (typeof project === 'string' && project !== 'uncategorized') return resolveProjectKey(project);
  } catch { /* 不写无项目审计 */ }
  return null;
}
