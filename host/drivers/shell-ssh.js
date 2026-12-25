/**
 * Rune 壳仍需要的 SSH 只读能力（明确壳能力表，非 RETIRED 同名续命）。
 *
 * - `shell.ssh.profiles`：档案列表（含 host-key 变更摘要）；项目键一律取令牌绑定项目，
 *   或 root/全局调用方显式给出的真实项目键；缺省/uncategorized 一律拒绝（D9）。
 * - `shell.ssh.guard`：命令守卫快照（全局只读事实，不需要项目键）。
 *
 * 旧的 RETIRED 写/管理动作（profile create/update/delete/repair/rotate/audit、
 * guard.set、hostkey.changes）已删除，不再提供同名壳入口。
 * L3：只 import L0-L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';
import { SHELL_CAPABILITY_NAMES } from '../protocol.js';
import { resolveProjectKey } from '../project-scope.js';
import { failure, serviceErrorCode, errorMessage } from '../operation-result.js';

const ok = (value) => ({ ok: true, value });
const SSH_PROFILE_ERROR_PREFIXES = Object.freeze(['ssh/']);
const profileFailure = (error) => failure(
  serviceErrorCode(error, 'ssh/profile-operation-failed', SSH_PROFILE_ERROR_PREFIXES),
  errorMessage(error),
);

/** 令牌绑定项目优先；root/全局调用方必须显式给真实项目键（resolveProjectKey 拒绝空值/uncategorized）。 */
function shellProjectKey(ctx) {
  if (ctx.scope?.level === 'project') return resolveProjectKey(ctx.scope.projectKey);
  return resolveProjectKey(ctx.params?.projectKey);
}

const RESULT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true });

const sshProfiles = defineCapability({
  name: SHELL_CAPABILITY_NAMES.SSH_PROFILES,
  title: 'SSH 档案列表（壳）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: { projectKey: { type: 'string' } },
      required: [],
      additionalProperties: false,
    },
    checks: {
      projectKey: (p) => (p?.projectKey === undefined || typeof p.projectKey === 'string'
        ? null
        : 'projectKey 必须是字符串'),
    },
  },
  result: RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: async (ctx) => {
    let projectKey;
    try {
      projectKey = shellProjectKey(ctx);
    } catch (error) {
      return failure('session/validation-failed', errorMessage(error));
    }
    const service = ctx.services.profiles;
    if (service === null || typeof service?.list !== 'function') {
      return failure('ssh/profile-service-unavailable', 'SSH 档案服务不可用');
    }
    try {
      return ok(await service.list({ projectKey }));
    } catch (error) {
      return profileFailure(error);
    }
  },
});

const sshGuard = defineCapability({
  name: SHELL_CAPABILITY_NAMES.SSH_GUARD,
  title: 'SSH 命令守卫快照（壳）',
  action: null,
  params: {
    schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    checks: {},
  },
  result: RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: (ctx) => {
    const guard = ctx.services.guard;
    if (guard === null || typeof guard?.snapshot !== 'function') {
      return failure('ssh/guard-unavailable', 'SSH 命令守卫不可用');
    }
    return ok({ guard: guard.snapshot() });
  },
});

export const shellSshDriver = defineDriver({
  id: 'shell-ssh',
  title: 'Shell-only SSH read capabilities',
  description: 'Exposes the explicit shell-only SSH profile list and command-guard snapshot capabilities.',
  capabilities: [sshProfiles, sshGuard],
});
