/**
 * F7 驱动能力声明契约（阶段 3，item 103）。
 *
 * 一个驱动用纯数据声明它能做什么：能力名、参数与结果模式、影响范围、资源需求、
 * 允许入口与处理函数。Host 在**装配期**校验这份声明（缺字段、重复、非法入口、
 * 引用了冻结动作表之外的名字、给不存在的 MCP 工具加映射——一律当场抛错），再把
 * 同一声明映射到既有的三个面：
 *
 *  1. **动作面**：`actionRows()` 产出 `{action, P, needsObject, run}` 行，`host/actions.js`
 *     把它挂到 `protocol.js` 的动作名上。分发、令牌/作用域授权、身份能力、信封与
 *     取消链仍由原分派器执行——这里只提供行，不另建一条分发路径。
 *  2. **MCP 面**：默认 `mcp: null`，不新增工具。显式声明 `mcp: {tool}` 时，工具名必须
 *     已存在于 `TOOL_NAMES`，且该工具原本就映射到同一个动作；装配期校验这条，所以
 *     「悄悄加第 13 个工具」在这里就过不去。描述/schema 与 12 KB 预算仍由
 *     `host/mcp-face.js` 与既有预算守卫负责，本模块不改写任何工具文案。
 *  3. **前端面**：`front: {action}` 只是一份**只读**映射，声明前端通过哪个冻结动作
 *     调这个能力。装配期只校验它是 `actionNames` 里的名字；前端契约本身（
 *     `client-src/lib/transport.js` 等）不在 Host 侧被 import，也不因本模块改变。
 *
 * `entries` 声明的是"哪一侧有正式映射/暴露面"（前端、MCP、CLI），**不是新的运行期
 * 授权门**：动作仍先经过原分派器的令牌/作用域/身份判据，能力不会新增拒绝路径。
 * `requires` 是能力主动声明的额外身份能力检查（当前 41 个公开动作没有使用），
 * 驱动特有的安全检查继续写在驱动自己的 `handler` 里。
 *
 * 驱动特有的安全检查（寄存器解析、芯片词表、工具文案、端口占用判定……）仍写在
 * 驱动自己的处理函数里；本模块只认识通用词汇，不认识任何具体驱动。
 *
 * L0 依赖：只 import `protocol.js` / `operation-result.js` / `client-identity.js`。
 * 不 import 服务、不碰文件系统，装配结果完全由传入的驱动列表决定。
 */

import { CLIENT_KINDS } from './protocol.js';
import { failure } from './operation-result.js';
import { AGENT_CAPABILITIES, HUMAN_CAPABILITIES, MCP_CAPABILITIES } from './client-identity.js';

/** 能力允许暴露的入口，与 `client.kind` 是同一份词汇（§4.1）。 */
export const ENTRY_POINTS = Object.freeze([...CLIENT_KINDS]);

/** 影响范围：数据跨项目还是项目内；触及哪类会话；读写日志。 */
export const IMPACT_SCOPES = Object.freeze(['global', 'project']);
export const IMPACT_SESSION_KINDS = Object.freeze(['none', 'serial', 'ssh', 'both']);
export const IMPACT_LOG_MODES = Object.freeze(['none', 'read', 'write']);

/** 资源需求：需要哪种传输、是否独占设备、是否回宿主路径。 */
export const RESOURCE_TRANSPORTS = Object.freeze(['serial', 'ssh']);

/** 结果/参数模式支持的 JSON Schema 子集（够校验声明完整性，不做运行期数据校验）。 */
export const SCHEMA_TYPES = Object.freeze(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

/**
 * 身份能力词汇：权限检查只能引用 `client-identity.js` 已经发过的那几个键，
 * 不从驱动声明里新造一个「能力」。
 */
export const IDENTITY_CAPABILITY_KEYS = Object.freeze([...new Set([
  ...Object.keys(HUMAN_CAPABILITIES),
  ...Object.keys(AGENT_CAPABILITIES),
  ...Object.keys(MCP_CAPABILITIES),
])]);

const CAPABILITY_MARK = Symbol('driver-contract.capability');
const DRIVER_MARK = Symbol('driver-contract.driver');

const CAPABILITY_FIELDS = Object.freeze([
  'name',
  'title',
  'action',
  'params',
  'result',
  'impact',
  'resources',
  'entries',
  'requires',
  'mcp',
  'front',
  'handler',
]);
const DRIVER_FIELDS = Object.freeze(['id', 'title', 'description', 'capabilities']);
const SCHEMA_FIELDS = Object.freeze([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'additionalProperties',
  'description',
]);

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const assertPlainObject = (value, label) => {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object`);
};

const assertString = (value, label, { pattern = null } = {}) => {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${label} must be a non-empty string`);
  if (pattern !== null && !pattern.test(value)) throw new TypeError(`${label} has an invalid shape: ${value}`);
};

const assertStringArray = (value, label, { allowed = null } = {}) => {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  if (new Set(value).size !== value.length) throw new TypeError(`${label} must not contain duplicates`);
  for (const item of value) {
    if (typeof item !== 'string' || item === '') throw new TypeError(`${label} must only contain non-empty strings`);
    if (allowed !== null && !allowed.includes(item)) {
      throw new TypeError(`${label} contains an illegal entry ${item}; allowed: ${allowed.join(' / ')}`);
    }
  }
  return value;
};

const rejectUnknownFields = (value, allowed, label) => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${label} has an unknown field ${key}`);
  }
};

const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
};

/**
 * 校验一份 schema 声明。只做结构校验：`type` 合法、对象的 `required` 必须出现在
 * `properties` 里、数组的 `items` 是 schema、叶子的 `enum` 非空且无重复。
 * 不校验运行期数据——动作结果仍由各处理器与既有测试负责。
 */
function assertSchema(schema, label, { requireObject = false } = {}) {
  assertPlainObject(schema, label);
  rejectUnknownFields(schema, SCHEMA_FIELDS, label);
  if (!SCHEMA_TYPES.includes(schema.type)) {
    throw new TypeError(`${label}.type must be one of ${SCHEMA_TYPES.join(' / ')}`);
  }
  if (requireObject && schema.type !== 'object') throw new TypeError(`${label}.type must be "object"`);
  if (schema.description !== undefined && typeof schema.description !== 'string') {
    throw new TypeError(`${label}.description must be a string`);
  }
  if (schema.type === 'object') {
    if (schema.properties !== undefined) {
      assertPlainObject(schema.properties, `${label}.properties`);
      for (const [name, child] of Object.entries(schema.properties)) {
        if (name === '') throw new TypeError(`${label}.properties must not have an empty name`);
        assertSchema(child, `${label}.properties.${name}`);
      }
    }
    if (schema.required !== undefined) {
      assertStringArray(schema.required, `${label}.required`);
      for (const name of schema.required) {
        if (!Object.hasOwn(schema.properties ?? {}, name)) {
          throw new TypeError(`${label}.required names ${name} but ${label}.properties does not declare it`);
        }
      }
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
      throw new TypeError(`${label}.additionalProperties must be a boolean`);
    }
    if (schema.items !== undefined || schema.enum !== undefined) {
      throw new TypeError(`${label}: an object schema cannot declare items or enum`);
    }
    return;
  }
  if (schema.type === 'array') {
    if (schema.items !== undefined) assertSchema(schema.items, `${label}.items`);
    if (schema.properties !== undefined || schema.required !== undefined
      || schema.additionalProperties !== undefined || schema.enum !== undefined) {
      throw new TypeError(`${label}: an array schema cannot declare properties, required, additionalProperties or enum`);
    }
    return;
  }
  if (schema.properties !== undefined || schema.required !== undefined
    || schema.items !== undefined || schema.additionalProperties !== undefined) {
    throw new TypeError(`${label}: a primitive schema cannot declare properties, required, items or additionalProperties`);
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      throw new TypeError(`${label}.enum must be a non-empty array`);
    }
    if (new Set(schema.enum).size !== schema.enum.length) throw new TypeError(`${label}.enum must not contain duplicates`);
    for (const item of schema.enum) {
      if (item !== null && !['string', 'number', 'boolean'].includes(typeof item)) {
        throw new TypeError(`${label}.enum must only contain JSON primitives`);
      }
    }
  }
}

function normalizeParams(params, label) {
  assertPlainObject(params, `${label}.params`);
  rejectUnknownFields(params, ['schema', 'checks'], `${label}.params`);
  assertSchema(params.schema, `${label}.params.schema`, { requireObject: true });
  const checks = params.checks ?? {};
  assertPlainObject(checks, `${label}.params.checks`);
  const properties = params.schema.properties ?? {};
  for (const [name, check] of Object.entries(checks)) {
    if (!Object.hasOwn(properties, name)) {
      throw new TypeError(`${label}.params.checks.${name} is not declared in params.schema.properties`);
    }
    if (typeof check !== 'function') throw new TypeError(`${label}.params.checks.${name} must be a function`);
  }
  return Object.freeze({ schema: freezeDeep(params.schema), checks: Object.freeze({ ...checks }) });
}

function normalizeImpact(impact, label) {
  assertPlainObject(impact, `${label}.impact`);
  rejectUnknownFields(impact, ['scope', 'sessions', 'logs'], `${label}.impact`);
  if (!IMPACT_SCOPES.includes(impact.scope)) {
    throw new TypeError(`${label}.impact.scope must be one of ${IMPACT_SCOPES.join(' / ')}`);
  }
  if (!IMPACT_SESSION_KINDS.includes(impact.sessions)) {
    throw new TypeError(`${label}.impact.sessions must be one of ${IMPACT_SESSION_KINDS.join(' / ')}`);
  }
  if (!IMPACT_LOG_MODES.includes(impact.logs)) {
    throw new TypeError(`${label}.impact.logs must be one of ${IMPACT_LOG_MODES.join(' / ')}`);
  }
  return Object.freeze({ scope: impact.scope, sessions: impact.sessions, logs: impact.logs });
}

function normalizeResources(resources, label) {
  assertPlainObject(resources, `${label}.resources`);
  rejectUnknownFields(resources, ['transports', 'exclusive', 'hostPaths'], `${label}.resources`);
  assertStringArray(resources.transports, `${label}.resources.transports`, { allowed: RESOURCE_TRANSPORTS });
  if (typeof resources.exclusive !== 'boolean') throw new TypeError(`${label}.resources.exclusive must be a boolean`);
  if (resources.hostPaths !== undefined && typeof resources.hostPaths !== 'boolean') {
    throw new TypeError(`${label}.resources.hostPaths must be a boolean`);
  }
  return Object.freeze({
    transports: Object.freeze([...resources.transports]),
    exclusive: resources.exclusive,
    hostPaths: resources.hostPaths ?? false,
  });
}

function normalizeRequires(requires, label) {
  const source = requires ?? {};
  assertPlainObject(source, `${label}.requires`);
  for (const [name, expected] of Object.entries(source)) {
    if (!IDENTITY_CAPABILITY_KEYS.includes(name)) {
      throw new TypeError(`${label}.requires.${name} is not an identity capability (${IDENTITY_CAPABILITY_KEYS.join(' / ')})`);
    }
    if (typeof expected !== 'boolean') throw new TypeError(`${label}.requires.${name} must be a boolean`);
  }
  return Object.freeze({ ...source });
}

function normalizeMcp(mcp, label) {
  if (mcp === undefined || mcp === null) return null;
  assertPlainObject(mcp, `${label}.mcp`);
  rejectUnknownFields(mcp, ['tool'], `${label}.mcp`);
  assertString(mcp.tool, `${label}.mcp.tool`);
  return Object.freeze({ tool: mcp.tool });
}

function normalizeFront(front, action, label) {
  if (front === undefined || front === null) return null;
  assertPlainObject(front, `${label}.front`);
  rejectUnknownFields(front, ['action'], `${label}.front`);
  assertString(front.action, `${label}.front.action`);
  if (action === null) throw new TypeError(`${label}.front requires an action mapping`);
  if (front.action !== action) {
    throw new TypeError(`${label}.front.action must equal ${label}.action (${action})`);
  }
  return Object.freeze({ action: front.action });
}

/**
 * 声明一个能力。返回冻结对象；缺字段、非法入口、schema 结构不对、入口与映射矛盾
 * 都在这里抛 `TypeError`，不会等到线上某个请求才暴露。
 *
 * @param {{
 *   name: string,
 *   title?: string,
 *   action?: string | null,
 *   params: { schema: object, checks?: Record<string, (params: object) => string | null> },
 *   result: object,
 *   impact: { scope: string, sessions: string, logs: string },
 *   resources: { transports: string[], exclusive: boolean, hostPaths?: boolean },
 *   entries: string[],
 *   requires?: Record<string, boolean>,
 *   mcp?: { tool: string } | null,
 *   front?: { action: string } | null,
 *   handler: (ctx: object) => object | Promise<object>,
 * }} spec
 */
export function defineCapability(spec) {
  assertPlainObject(spec, 'defineCapability');
  rejectUnknownFields(spec, CAPABILITY_FIELDS, 'defineCapability');
  assertString(spec.name, 'defineCapability.name', { pattern: /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/ });
  if (spec.title !== undefined && typeof spec.title !== 'string') {
    throw new TypeError('defineCapability.title must be a string');
  }

  const action = spec.action ?? null;
  if (action !== null) assertString(action, 'defineCapability.action');
  const entries = assertStringArray(spec.entries, 'defineCapability.entries', { allowed: ENTRY_POINTS });
  if (action !== null && entries.length === 0) {
    throw new TypeError(`defineCapability.entries must name at least one entry for action ${action}`);
  }

  const params = normalizeParams(spec.params, 'defineCapability');
  assertSchema(spec.result, 'defineCapability.result');
  const impact = normalizeImpact(spec.impact, 'defineCapability');
  const resources = normalizeResources(spec.resources, 'defineCapability');
  const requires = normalizeRequires(spec.requires, 'defineCapability');
  const mcp = normalizeMcp(spec.mcp, 'defineCapability');
  const front = normalizeFront(spec.front, action, 'defineCapability');
  if (mcp !== null && (action === null || !entries.includes('mcp'))) {
    throw new TypeError('defineCapability: an mcp mapping requires an action and the "mcp" entry');
  }
  if (mcp !== null && spec.action === undefined) {
    throw new TypeError('defineCapability: an mcp mapping requires an explicit action');
  }
  if (front !== null && !entries.includes('shell')) {
    throw new TypeError('defineCapability: a front mapping requires the "shell" entry');
  }
  if (typeof spec.handler !== 'function') throw new TypeError('defineCapability.handler must be a function');

  const capability = {
    name: spec.name,
    title: spec.title ?? '',
    action,
    params,
    result: freezeDeep(spec.result),
    impact,
    resources,
    entries: Object.freeze([...entries]),
    requires,
    mcp,
    front,
    handler: spec.handler,
  };
  Object.defineProperty(capability, CAPABILITY_MARK, { value: true });
  return Object.freeze(capability);
}

/** @param {unknown} value */
export function isCapability(value) {
  return value !== null && typeof value === 'object' && value[CAPABILITY_MARK] === true;
}

/**
 * 声明一个驱动：一个 id、一组能力。能力必须由 `defineCapability` 产出，同一驱动内
 * 不允许重名。跨驱动的重名、动作重复与 MCP 映射合法性在装配期判。
 *
 * @param {{
 *   id: string,
 *   title?: string,
 *   description?: string,
 *   capabilities: object[],
 * }} spec
 */
export function defineDriver(spec) {
  assertPlainObject(spec, 'defineDriver');
  rejectUnknownFields(spec, DRIVER_FIELDS, 'defineDriver');
  assertString(spec.id, 'defineDriver.id', { pattern: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/ });
  if (spec.title !== undefined && typeof spec.title !== 'string') {
    throw new TypeError('defineDriver.title must be a string');
  }
  if (spec.description !== undefined && typeof spec.description !== 'string') {
    throw new TypeError('defineDriver.description must be a string');
  }
  if (!Array.isArray(spec.capabilities) || spec.capabilities.length === 0) {
    throw new TypeError('defineDriver.capabilities must be a non-empty array');
  }
  const names = new Set();
  for (const capability of spec.capabilities) {
    if (!isCapability(capability)) {
      throw new TypeError('defineDriver.capabilities must only contain values produced by defineCapability');
    }
    if (names.has(capability.name)) {
      throw new TypeError(`defineDriver: duplicate capability ${capability.name} inside driver ${spec.id}`);
    }
    names.add(capability.name);
  }
  const driver = {
    id: spec.id,
    title: spec.title ?? '',
    description: spec.description ?? '',
    capabilities: Object.freeze([...spec.capabilities]),
  };
  Object.defineProperty(driver, DRIVER_MARK, { value: true });
  return Object.freeze(driver);
}

/** @param {unknown} value */
export function isDriver(value) {
  return value !== null && typeof value === 'object' && value[DRIVER_MARK] === true;
}

/** 权限检查：声明了 `requires` 的能力先比对验证过的身份能力，缺一个就统一拒绝。 */
function requirementFailure(capability, ctx) {
  for (const [name, expected] of Object.entries(capability.requires)) {
    const actual = ctx?.capabilities?.[name] === true;
    if (actual !== expected) {
      return failure('host/unauthorized', `capability ${name} is required by ${capability.name}`);
    }
  }
  return null;
}

function invokeCapability(capability, ctx) {
  const denied = requirementFailure(capability, ctx);
  if (denied !== null) return denied;
  return capability.handler(ctx);
}

/**
 * 装配一份驱动注册表，并在装配期做完整校验：
 *
 *  - 驱动 id / 能力名 / 动作映射不得重复（同一动作只能有一个能力拥有）；
 *  - `action` 必须在传入的冻结动作表里（生产用 `ACTION_LIST`，测试可传合成表）；
 *  - `mcp.tool` 必须已存在，且该工具原本就映射到同一个动作——默认不新增工具；
 *  - `front.action` 必须在动作表里（前端映射只读，不改 UI）；
 *  - 入口/映射的一致性由 `defineCapability` 先判，这里再复核一遍。
 *
 * @param {{
 *   drivers: object[],
 *   actionNames: string[],
 *   toolNames?: string[],
 *   toolActions?: Record<string, string>,
 * }} options
 */
export function assembleDriverRegistry({ drivers, actionNames, toolNames = [], toolActions = {} } = {}) {
  if (!Array.isArray(drivers)) throw new TypeError('assembleDriverRegistry.drivers must be an array');
  assertStringArray(actionNames, 'assembleDriverRegistry.actionNames');
  if (toolNames !== undefined) assertStringArray(toolNames, 'assembleDriverRegistry.toolNames');
  if (toolActions !== undefined) assertPlainObject(toolActions, 'assembleDriverRegistry.toolActions');

  const driverIds = new Set();
  const byName = new Map();
  const actionOwners = new Map();
  const capabilities = [];
  for (const driver of drivers) {
    if (!isDriver(driver)) {
      throw new TypeError('assembleDriverRegistry.drivers must only contain values produced by defineDriver');
    }
    if (driverIds.has(driver.id)) throw new TypeError(`assembleDriverRegistry: duplicate driver id ${driver.id}`);
    driverIds.add(driver.id);
    for (const capability of driver.capabilities) {
      if (byName.has(capability.name)) {
        throw new TypeError(`assembleDriverRegistry: duplicate capability ${capability.name}`);
      }
      byName.set(capability.name, capability);
      capabilities.push(capability);

      if (capability.action !== null) {
        if (!actionNames.includes(capability.action)) {
          throw new TypeError(`assembleDriverRegistry: ${capability.name} maps to ${capability.action}, which is not in the frozen action table`);
        }
        if (actionOwners.has(capability.action)) {
          throw new TypeError(`assembleDriverRegistry: action ${capability.action} is claimed by both ${actionOwners.get(capability.action)} and ${capability.name}`);
        }
        actionOwners.set(capability.action, capability.name);
      }
      if (capability.mcp !== null) {
        if (!toolNames.includes(capability.mcp.tool)) {
          throw new TypeError(`assembleDriverRegistry: ${capability.name} maps to MCP tool ${capability.mcp.tool}, which does not exist; new tools are not allowed`);
        }
        if (!Object.hasOwn(toolActions, capability.mcp.tool)
          || toolActions[capability.mcp.tool] !== capability.action) {
          throw new TypeError(`assembleDriverRegistry: MCP tool ${capability.mcp.tool} does not already map to ${capability.action}`);
        }
      }
      if (capability.front !== null && !actionNames.includes(capability.front.action)) {
        throw new TypeError(`assembleDriverRegistry: ${capability.name} front mapping ${capability.front.action} is not in the frozen action table`);
      }
    }
  }

  const rows = [];
  const rowByAction = new Map();
  for (const capability of capabilities) {
    if (capability.action === null) continue;
    const row = Object.freeze({
      action: capability.action,
      P: capability.params.checks,
      needsObject: true,
      run: (ctx) => invokeCapability(capability, ctx),
    });
    rows.push(row);
    rowByAction.set(capability.action, row);
  }

  const frontMapping = Object.freeze(capabilities
    .filter((capability) => capability.front !== null)
    .map((capability) => Object.freeze({ capability: capability.name, action: capability.front.action })));
  const mcpMapping = Object.freeze(capabilities
    .filter((capability) => capability.mcp !== null)
    .map((capability) => Object.freeze({
      capability: capability.name,
      tool: capability.mcp.tool,
      action: capability.action,
    })));

  return Object.freeze({
    drivers: Object.freeze([...drivers]),
    capabilities: Object.freeze([...capabilities]),
    getCapability: (name) => byName.get(name) ?? null,
    actionRows: () => rows,
    actionRowFor: (action) => rowByAction.get(action) ?? null,
    frontMapping: () => frontMapping,
    mcpMapping: () => mcpMapping,
    /**
     * 契约级调用口：给没有公开动作的**内部能力**（模拟驱动就是这种）一个可达路径，
     * 同时复用同一份权限检查。`/rpc`、MCP 与前端都不会走到这里。
     */
    invoke: (name, ctx) => {
      const capability = byName.get(name);
      if (capability === undefined) throw new TypeError(`assembleDriverRegistry: unknown capability ${name}`);
      return invokeCapability(capability, ctx);
    },
  });
}
