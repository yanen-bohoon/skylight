/**
 * 项目注册表驱动：`projects.list/create/delete` 的壳专用入口（action:null，entries:['shell']）。
 *
 * 不是公开 41 动作、不新增 MCP 工具；授权与参数校验走动作层同一条 `runRequest` 管线，
 * 只有 root token + 已验证的 shell 身份能经 `/rpc` 的壳专用分派口调用。
 *
 * L3：只 import L0-L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';
import { PROJECT_ACTION_NAMES, PROJECT_ACTION_LIST } from '../project-registry.js';
import { PROJECT_ACTION_PARAMS, PROJECT_SHELL_HANDLERS } from '../project-actions.js';

const PROJECT_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    value: { type: 'object' },
  },
  required: ['ok'],
  additionalProperties: true,
});

function projectCapability(action, title, schema, handler) {
  return defineCapability({
    name: action,
    title,
    action: null,
    params: {
      schema,
      checks: PROJECT_ACTION_PARAMS[action],
    },
    result: PROJECT_RESULT_SCHEMA,
    impact: { scope: 'project', sessions: 'none', logs: 'none' },
    resources: { transports: [], exclusive: false },
    entries: ['shell'],
    requires: { humanTerminalInput: true },
    mcp: null,
    front: null,
    handler,
  });
}

const projectsList = projectCapability(
  PROJECT_ACTION_LIST[0],
  '项目注册表列表（壳）',
  { type: 'object', properties: {}, additionalProperties: false },
  PROJECT_SHELL_HANDLERS.list,
);

const projectsCreate = projectCapability(
  PROJECT_ACTION_LIST[1],
  '创建项目（壳）',
  {
    type: 'object',
    properties: {
      name: { type: 'string' },
      folders: { type: 'array', items: { type: 'string' } },
    },
    required: ['name', 'folders'],
    additionalProperties: false,
  },
  PROJECT_SHELL_HANDLERS.create,
);

const projectsDelete = projectCapability(
  PROJECT_ACTION_LIST[2],
  '删除项目（壳）',
  {
    type: 'object',
    properties: { key: { type: 'string' } },
    required: ['key'],
    additionalProperties: false,
  },
  PROJECT_SHELL_HANDLERS.delete,
);

const projectsRename = projectCapability(
  PROJECT_ACTION_LIST[3],
  '重命名项目（壳）',
  {
    type: 'object',
    properties: {
      key: { type: 'string' },
      name: { type: 'string' },
    },
    required: ['key', 'name'],
    additionalProperties: false,
  },
  PROJECT_SHELL_HANDLERS.rename,
);

export const projectRegistryDriver = defineDriver({
  id: 'project-registry',
  title: '项目注册表（壳）',
  description: 'projects.list/create/delete/rename，只对已验证的壳身份开放；持久化项目源文件夹。',
  capabilities: [projectsList, projectsCreate, projectsDelete, projectsRename],
});

void PROJECT_ACTION_NAMES;
