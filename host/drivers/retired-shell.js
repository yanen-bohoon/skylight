/**
 * U7 首批迁出：旧 RETIRED 动作（ssh.profiles.* / ssh.guard.* / ssh.hostkey.changes）
 * 不再占公开 41 动作表，只保留壳专用入口（action:null, entries:['shell']）。
 *
 * 名称与 Rune 壳既有调用保持不变；授权仍走动作层同一套 root + 已验证 shell 身份判据。
 * L3：只 import L0-L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';
import { failure, serviceErrorCode, errorMessage } from '../operation-result.js';
import { resolveProjectKey } from '../project-scope.js';

const ok = (value) => ({ ok: true, value });
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value, label) => (typeof value === 'string' && value.trim() !== '' ? null : `${label} 必须是非空字符串`);
const optionalString = (value, label) => (value === undefined || typeof value === 'string' ? null : `${label} 必须是字符串`);
const profileIdProblem = (value) => nonEmptyString(value, 'profileId');
const optionalLimitProblem = (value) => (
  value === undefined || (Number.isInteger(value) && value >= 1 && value <= 500) ? null : 'limit 必须是 1–500 的整数'
);
const optionalProjectKey = (value, label) => (
  value === undefined || value === null || (typeof value === 'string' && value.trim() !== '')
    ? null
    : `${label} 必须是非空字符串`
);
const SSH_PROFILE_ERROR_PREFIXES = Object.freeze(['ssh/']);
const profileFailure = (error) => failure(
  serviceErrorCode(error, 'ssh/profile-operation-failed', SSH_PROFILE_ERROR_PREFIXES),
  errorMessage(error),
);

function profileValues(ctx) {
  const values = {};
  if (ctx.params?.projectKey !== undefined && ctx.params?.projectKey !== null) {
    values.projectKey = resolveProjectKey(ctx.params.projectKey);
  }
  for (const name of ['profileId', 'password', 'limit']) {
    if (ctx.params?.[name] === undefined) continue;
    values[name] = typeof ctx.params[name] === 'string' ? ctx.params[name].trim() : ctx.params[name];
  }
  if (ctx.params?.patch !== undefined) values.patch = ctx.params.patch;
  if (ctx.params?.profile !== undefined || ctx.params?.fields !== undefined) {
    values.profile = ctx.params.profile !== undefined ? ctx.params.profile : ctx.params.fields;
  }
  return values;
}

async function profileCall(ctx, method, key) {
  const service = ctx.services.profiles;
  if (service === null || typeof service?.[method] !== 'function') {
    return failure('ssh/profile-service-unavailable', 'SSH 档案服务不可用');
  }
  try {
    const values = await service[method](profileValues(ctx));
    return key === null ? ok(values) : ok({ [key]: values });
  } catch (error) {
    return profileFailure(error);
  }
}

const PROJECT_KEY_PROPERTY = { type: 'string' };
const PROJECT_KEY_CHECK = (p) => optionalProjectKey(p?.projectKey, 'projectKey');
const RESULT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true });

function shellCapability(name, title, properties, checks, handler) {
  return defineCapability({
    name,
    title,
    action: null,
    params: {
      schema: { type: 'object', properties, required: [], additionalProperties: false },
      checks,
    },
    result: RESULT_SCHEMA,
    impact: { scope: 'project', sessions: 'none', logs: 'none' },
    resources: { transports: [], exclusive: false },
    entries: ['shell'],
    requires: { humanTerminalInput: true },
    mcp: null,
    front: null,
    handler,
  });
}

const profilesList = shellCapability(
  'ssh.profiles.list',
  'SSH 档案列表（壳）',
  { projectKey: PROJECT_KEY_PROPERTY },
  { projectKey: PROJECT_KEY_CHECK },
  (ctx) => profileCall(ctx, 'list', null),
);

const profilesCreate = shellCapability(
  'ssh.profiles.create',
  '创建 SSH 档案（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profile: { type: 'object' }, fields: { type: 'object' } },
  {
    projectKey: PROJECT_KEY_CHECK,
    profile: (p) => (p?.profile === undefined || isPlainObject(p.profile) ? null : 'profile 必须是一个对象'),
    fields: (p) => (p?.fields === undefined || isPlainObject(p.fields) ? null : 'fields 必须是一个对象'),
  },
  (ctx) => profileCall(ctx, 'create', 'profile'),
);

const profilesUpdate = shellCapability(
  'ssh.profiles.update',
  '更新 SSH 档案（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profileId: { type: 'string' }, patch: { type: 'object' } },
  {
    projectKey: PROJECT_KEY_CHECK,
    profileId: (p) => profileIdProblem(p?.profileId),
    patch: (p) => (isPlainObject(p?.patch) ? null : 'patch 必须是一个对象'),
  },
  (ctx) => profileCall(ctx, 'update', 'profile'),
);

const profilesDelete = shellCapability(
  'ssh.profiles.delete',
  '删除 SSH 档案（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profileId: { type: 'string' } },
  { projectKey: PROJECT_KEY_CHECK, profileId: (p) => profileIdProblem(p?.profileId) },
  (ctx) => profileCall(ctx, 'delete', null),
);

const profilesRepair = shellCapability(
  'ssh.profiles.repair',
  '修复 SSH 档案（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profileId: { type: 'string' }, password: { type: 'string' } },
  { projectKey: PROJECT_KEY_CHECK, profileId: (p) => profileIdProblem(p?.profileId), password: (p) => optionalString(p?.password, 'password') },
  (ctx) => profileCall(ctx, 'repair', 'profile'),
);

const profilesRotate = shellCapability(
  'ssh.profiles.rotate',
  '轮换 SSH 档案（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profileId: { type: 'string' }, password: { type: 'string' } },
  { projectKey: PROJECT_KEY_CHECK, profileId: (p) => profileIdProblem(p?.profileId), password: (p) => optionalString(p?.password, 'password') },
  (ctx) => profileCall(ctx, 'rotate', 'profile'),
);

const profilesAudit = shellCapability(
  'ssh.profiles.audit',
  'SSH 档案审计（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profileId: { type: 'string' }, limit: { type: 'integer' } },
  {
    projectKey: PROJECT_KEY_CHECK,
    profileId: (p) => (p?.profileId === undefined ? null : profileIdProblem(p.profileId)),
    limit: (p) => optionalLimitProblem(p?.limit),
  },
  (ctx) => profileCall(ctx, 'listAudit', 'events'),
);

const guardGet = shellCapability(
  'ssh.guard.get',
  'SSH 命令守卫快照（壳）',
  {},
  {},
  (ctx) => {
    const guard = ctx.services.guard;
    if (guard === null || typeof guard?.snapshot !== 'function') return failure('ssh/guard-unavailable', 'SSH 命令守卫不可用');
    return ok({ guard: guard.snapshot() });
  },
);

const guardSet = shellCapability(
  'ssh.guard.set',
  'SSH 命令守卫设置（壳）',
  { enabled: { type: 'object' }, custom: { type: 'array', items: { type: 'string' } } },
  {
    enabled: (p) => {
      if (p?.enabled === undefined) return null;
      if (!isPlainObject(p.enabled)) return 'enabled 必须是一个对象';
      for (const cls of ['A', 'B', 'C', 'custom']) {
        if (p.enabled[cls] !== undefined && typeof p.enabled[cls] !== 'boolean') return `enabled.${cls} 必须是布尔值`;
      }
      return null;
    },
    custom: (p) => (p?.custom === undefined
      || (Array.isArray(p.custom) && p.custom.every((item) => typeof item === 'string' && item.trim() !== '' && item.length <= 200))
      ? null
      : 'custom 必须是不超过 200 字的非空字符串数组'),
  },
  (ctx) => {
    const guard = ctx.services.guard;
    if (guard === null || typeof guard?.update !== 'function') return failure('ssh/guard-unavailable', 'SSH 命令守卫不可用');
    const patch = {};
    if (ctx.params.enabled !== undefined) patch.enabled = ctx.params.enabled;
    if (ctx.params.custom !== undefined) patch.custom = ctx.params.custom;
    try {
      return ok({ guard: guard.update(patch) });
    } catch (error) {
      return failure('ssh/guard-save-failed', errorMessage(error));
    }
  },
);

const hostkeyChanges = shellCapability(
  'ssh.hostkey.changes',
  'SSH 主机密钥变更（壳）',
  { projectKey: PROJECT_KEY_PROPERTY, profileId: { type: 'string' }, limit: { type: 'integer' } },
  {
    projectKey: PROJECT_KEY_CHECK,
    profileId: (p) => (p?.profileId === undefined ? null : profileIdProblem(p.profileId)),
    limit: (p) => optionalLimitProblem(p?.limit),
  },
  (ctx) => profileCall(ctx, 'listHostKeyChanges', 'changes'),
);

export const retiredShellDriver = defineDriver({
  id: 'retired-shell',
  title: 'Legacy shell-only management actions',
  description: 'Moves the legacy RETIRED management actions out of the public action table into shell-only capabilities.',
  capabilities: [
    profilesList,
    profilesCreate,
    profilesUpdate,
    profilesDelete,
    profilesRepair,
    profilesRotate,
    profilesAudit,
    guardGet,
    guardSet,
    hostkeyChanges,
  ],
});
