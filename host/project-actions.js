/**
 * 壳专用项目注册表动作的处理器与参数表（`projects.list/create/delete`）。
 *
 * 名字不在公开 41 动作里，也不映射 MCP 工具；只在 F7 能力声明里以 `entries: ['shell']`
 * 注册，经 `/rpc` 的壳专用分派口执行。授权仍由 `host/actions.js` 的同一个
 * `runRequest` 判：root token + 已验证的 shell 身份。
 *
 * L3：只 import L0-L3。
 */

import {
  errorDetails,
  failure,
  operationErrorMessage,
  serviceErrorCode,
} from './operation-result.js';
import { PROJECT_ACTION_NAMES } from './project-registry.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (value, label) => (
  typeof value === 'string' && value.trim() !== '' ? null : `${label} 必须是非空字符串`
);

const P_LIST = Object.freeze({});

const P_CREATE = Object.freeze({
  name: (p) => nonEmptyString(p?.name, 'name'),
  folders: (p) => {
    if (!Array.isArray(p?.folders) || p.folders.length === 0) return 'folders 必须是非空数组';
    if (p.folders.length > 32) return 'folders 最多 32 个';
    for (const folder of p.folders) {
      const problem = nonEmptyString(folder, 'folders[]');
      if (problem !== null) return problem;
    }
    return null;
  },
});

const P_DELETE = Object.freeze({
  key: (p) => nonEmptyString(p?.key, 'key'),
});

const P_RENAME = Object.freeze({
  key: (p) => nonEmptyString(p?.key, 'key'),
  name: (p) => nonEmptyString(p?.name, 'name'),
});

export const PROJECT_ACTION_PARAMS = Object.freeze({
  [PROJECT_ACTION_NAMES.LIST]: P_LIST,
  [PROJECT_ACTION_NAMES.CREATE]: P_CREATE,
  [PROJECT_ACTION_NAMES.DELETE]: P_DELETE,
  [PROJECT_ACTION_NAMES.RENAME]: P_RENAME,
});

function registryOf(ctx) {
  const service = ctx.services?.projects;
  if (service === null || typeof service !== 'object'
    || typeof service.list !== 'function'
    || typeof service.create !== 'function'
    || typeof service.delete !== 'function'
    || typeof service.rename !== 'function') {
    return null;
  }
  return service;
}

function projectFailure(error) {
  return failure(
    serviceErrorCode(error, 'session/validation-failed'),
    operationErrorMessage(error),
    { details: errorDetails(error) },
  );
}

async function runProjectsList(ctx) {
  const registry = registryOf(ctx);
  if (registry === null) return failure('host/internal', '项目注册表服务不可用');
  try {
    return { ok: true, value: { projects: await registry.list() } };
  } catch (error) {
    return projectFailure(error);
  }
}

async function runProjectsCreate(ctx) {
  const registry = registryOf(ctx);
  if (registry === null) return failure('host/internal', '项目注册表服务不可用');
  try {
    const project = await registry.create({
      name: ctx.params.name,
      folders: ctx.params.folders,
    });
    return { ok: true, value: { project } };
  } catch (error) {
    return projectFailure(error);
  }
}

async function runProjectsDelete(ctx) {
  const registry = registryOf(ctx);
  if (registry === null) return failure('host/internal', '项目注册表服务不可用');
  try {
    const deleted = await registry.delete(ctx.params.key);
    return { ok: true, value: { deleted } };
  } catch (error) {
    return projectFailure(error);
  }
}

async function runProjectsRename(ctx) {
  const registry = registryOf(ctx);
  if (registry === null) return failure('host/internal', '项目注册表服务不可用');
  try {
    const project = await registry.rename({ key: ctx.params.key, name: ctx.params.name });
    return { ok: true, value: { project } };
  } catch (error) {
    return projectFailure(error);
  }
}

export const PROJECT_SHELL_HANDLERS = Object.freeze({
  list: runProjectsList,
  create: runProjectsCreate,
  delete: runProjectsDelete,
  rename: runProjectsRename,
});

export { isPlainObject };
