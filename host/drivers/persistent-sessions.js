/**
 * 明窗持久会话壳能力（PR-1）：
 *
 * - `sessions.persistent.rounds`：分页读取某持久会话的轮次摘要（最新在前）。
 * - `sessions.persistent.timeline`：懒加载单轮事件时间线 + 原始归档分页（裁剪只记 gap，不删摘要）。
 * - `sessions.persistent.topic.create`：同一可信对象下手动新建并命名独立主题会话。
 *
 * 全部 `action: null / entries: ['shell'] / mcp: null`：不改 30 个公开动作表、不新增 MCP 工具。
 * 只有 root token + 已验证 shell 人类身份可调用（zero human approval）。
 * L3：只 import L0-L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';
import { SHELL_CAPABILITY_NAMES } from '../protocol.js';
import { GLOBAL_SCOPE, resolveScope } from '../project-scope.js';
import { errorMessage, failure, serviceErrorCode } from '../operation-result.js';

const ok = (value) => ({ ok: true, value });
const RESULT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: true });
const UNAVAILABLE = () => failure('session/persistent-unavailable', '持久会话服务不可用');

const optionalString = (p, name) => (p?.[name] === undefined || typeof p[name] === 'string'
  ? null
  : `${name} 必须是字符串`);
const requiredString = (p, name) => (typeof p?.[name] === 'string' && p[name].trim() !== ''
  ? null
  : `${name} 必须是非空字符串`);
const optionalInt = (name, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => (p) => (
  p?.[name] === undefined
    ? null
    : (Number.isInteger(p[name]) && p[name] >= min && p[name] <= max
      ? null
      : `${name} 必须是 ${min}–${max} 的整数`)
);

function shellScope(ctx, params = ctx.params ?? {}) {
  if (ctx.scope?.level === 'project') return ctx.scope;
  if (typeof params.projectKey === 'string' && params.projectKey.trim() !== '') {
    return resolveScope({ level: 'project', projectKey: params.projectKey });
  }
  return GLOBAL_SCOPE;
}

function failureFrom(error, fallback) {
  return failure(
    serviceErrorCode(error, fallback, ['session/']),
    errorMessage(error),
  );
}

const rounds = defineCapability({
  name: SHELL_CAPABILITY_NAMES.PERSISTENT_ROUNDS,
  title: '持久会话轮次摘要（壳）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        devSessionId: { type: 'string' },
        projectKey: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        cursor: { type: 'string' },
      },
      required: ['devSessionId'],
      additionalProperties: false,
    },
    checks: {
      devSessionId: (p) => requiredString(p, 'devSessionId'),
      projectKey: (p) => optionalString(p, 'projectKey'),
      offset: optionalInt('offset', { min: 0 }),
      limit: optionalInt('limit', { min: 1, max: 200 }),
      cursor: (p) => {
        if (p?.cursor === undefined) return null;
        if (p.offset !== undefined) return 'cursor 与 offset 只能给一个';
        if (typeof p.cursor !== 'string' || p.cursor.trim() === '' || p.cursor.length > 4096) {
          return 'cursor 必须是不透明非空字符串';
        }
        return null;
      },
    },
  },
  result: RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: (ctx) => {
    const service = ctx.services?.sessions;
    if (service === null || typeof service?.listPersistentSessionRounds !== 'function') {
      return UNAVAILABLE();
    }
    let scope;
    try {
      scope = shellScope(ctx);
    } catch (error) {
      return failure('session/validation-failed', errorMessage(error));
    }
    const { devSessionId, offset, limit, cursor } = ctx.params;
    try {
      const result = service.listPersistentSessionRounds(devSessionId.trim(), {
        scope,
        ...offset === undefined ? {} : { offset },
        ...limit === undefined ? {} : { limit },
        ...cursor === undefined ? {} : { cursor },
      });
      if (result === null) {
        return failure('session/not-found', `没有持久会话 ${devSessionId}`);
      }
      return ok(result);
    } catch (error) {
      return failureFrom(error, 'session/persistent-failed');
    }
  },
});

const timeline = defineCapability({
  name: SHELL_CAPABILITY_NAMES.PERSISTENT_TIMELINE,
  title: '持久会话单轮时间线懒加载（壳）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        devSessionId: { type: 'string' },
        roundId: { type: 'string' },
        projectKey: { type: 'string' },
        eventOffset: { type: 'integer' },
        eventLimit: { type: 'integer' },
        eventCursor: { type: 'string' },
        offsetBytes: { type: 'integer' },
        maxBytes: { type: 'integer' },
      },
      required: ['devSessionId', 'roundId'],
      additionalProperties: false,
    },
    checks: {
      devSessionId: (p) => requiredString(p, 'devSessionId'),
      roundId: (p) => requiredString(p, 'roundId'),
      projectKey: (p) => optionalString(p, 'projectKey'),
      eventOffset: optionalInt('eventOffset', { min: 0 }),
      eventLimit: optionalInt('eventLimit', { min: 1, max: 200 }),
      eventCursor: (p) => {
        if (p?.eventCursor === undefined) return null;
        if (p.eventOffset !== undefined) return 'eventCursor 与 eventOffset 只能给一个';
        if (typeof p.eventCursor !== 'string' || p.eventCursor.trim() === '' || p.eventCursor.length > 4096) {
          return 'eventCursor 必须是不透明非空字符串';
        }
        return null;
      },
      offsetBytes: optionalInt('offsetBytes', { min: 0 }),
      maxBytes: optionalInt('maxBytes', { min: 1 }),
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
    const service = ctx.services?.sessions;
    if (service === null || typeof service?.readPersistentRoundTimeline !== 'function') {
      return UNAVAILABLE();
    }
    let scope;
    try {
      scope = shellScope(ctx);
    } catch (error) {
      return failure('session/validation-failed', errorMessage(error));
    }
    const { devSessionId, roundId, eventOffset, eventLimit, eventCursor, offsetBytes, maxBytes } = ctx.params;
    try {
      const result = await service.readPersistentRoundTimeline(devSessionId.trim(), roundId.trim(), {
        scope,
        ...eventOffset === undefined ? {} : { eventOffset },
        ...eventLimit === undefined ? {} : { eventLimit },
        ...eventCursor === undefined ? {} : { eventCursor },
        ...offsetBytes === undefined ? {} : { offsetBytes },
        ...maxBytes === undefined ? {} : { maxBytes },
      });
      if (result === null) {
        return failure('session/not-found', `没有持久会话或轮次 ${devSessionId}/${roundId}`);
      }
      return ok(result);
    } catch (error) {
      return failureFrom(error, 'session/persistent-failed');
    }
  },
});

const topicCreate = defineCapability({
  name: SHELL_CAPABILITY_NAMES.PERSISTENT_TOPIC_CREATE,
  title: '新建命名主题会话（壳）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        projectKey: { type: 'string' },
        baseDevSessionId: { type: 'string' },
        stableId: { type: 'string' },
        targetDeviceId: { type: 'string' },
        host: { type: 'string' },
        port: { type: 'integer' },
        user: { type: 'string' },
        hostKeyFingerprint: { type: 'string' },
        topicId: { type: 'string' },
        name: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    checks: {
      projectKey: (p) => optionalString(p, 'projectKey'),
      baseDevSessionId: (p) => optionalString(p, 'baseDevSessionId'),
      stableId: (p) => optionalString(p, 'stableId'),
      targetDeviceId: (p) => optionalString(p, 'targetDeviceId'),
      host: (p) => optionalString(p, 'host'),
      port: optionalInt('port', { min: 1, max: 65535 }),
      user: (p) => optionalString(p, 'user'),
      hostKeyFingerprint: (p) => optionalString(p, 'hostKeyFingerprint'),
      topicId: (p) => optionalString(p, 'topicId'),
      name: (p) => {
        if (typeof p?.name !== 'string' || p.name.trim() === '') return 'name 必须是非空字符串';
        if (p.name.trim().length > 40) return 'name 不能超过 40 个字符';
        return null;
      },
    },
  },
  result: RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: (ctx) => {
    const service = ctx.services?.sessions;
    if (service === null || typeof service?.createPersistentTopicSession !== 'function') {
      return UNAVAILABLE();
    }
    let scope;
    try {
      scope = ctx.scope?.level === 'project' ? ctx.scope : GLOBAL_SCOPE;
    } catch (error) {
      return failure('session/validation-failed', errorMessage(error));
    }
    const params = ctx.params;
    try {
      const card = service.createPersistentTopicSession({
        scope,
        ...params.projectKey === undefined ? {} : { projectKey: params.projectKey },
        ...params.baseDevSessionId === undefined ? {} : { baseDevSessionId: params.baseDevSessionId },
        ...params.stableId === undefined ? {} : { stableId: params.stableId },
        ...params.targetDeviceId === undefined ? {} : { targetDeviceId: params.targetDeviceId },
        ...params.host === undefined ? {} : { host: params.host },
        ...params.port === undefined ? {} : { port: params.port },
        ...params.user === undefined ? {} : { user: params.user },
        ...params.hostKeyFingerprint === undefined ? {} : { hostKeyFingerprint: params.hostKeyFingerprint },
        ...params.topicId === undefined ? {} : { topicId: params.topicId },
        name: params.name,
      });
      return ok(card);
    } catch (error) {
      return failureFrom(error, 'session/persistent-failed');
    }
  },
});

export const persistentSessionsDriver = defineDriver({
  id: 'persistent-sessions',
  title: 'Mingchuang persistent session shell capabilities',
  description: 'Exposes lazy persistent round/timeline reads and named topic creation to the shell.',
  capabilities: [rounds, timeline, topicCreate],
});
