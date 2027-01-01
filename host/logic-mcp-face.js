/**
 * Optional independent MCP face for the logic analyzer module (four tools).
 *
 * Never merged into the core `TOOLS` list. When the module is disabled this
 * file is not loaded and the core tools/list bytes stay identical to baseline.
 * `/mcp/logic` and `/rpc` share this same validation and result mapping.
 */

import {
  LOGIC_EDGES_ACTIONS,
  LOGIC_SESSION_ACTIONS,
  LOGIC_CAPTURE_ACTIONS,
  LOGIC_READ_ACTIONS,
  LOGIC_TOOL_ACTIONS,
  LOGIC_TOOL_NAMES,
  LOGIC_LIMITS,
  decodeEdgeCursor,
} from './logic-contract.js';
import { mcpProjectKeyProblem } from './project-scope.js';

const projectSchema = Object.freeze({ type: 'string', description: 'Required literal project key.' });
const sessionIdSchema = Object.freeze({ type: 'string', minLength: 1, maxLength: 200 });
const captureIdSchema = Object.freeze({ type: 'string', minLength: 1, maxLength: 200 });
const generatedSchema = Object.freeze({ type: 'integer', minimum: 0 });
const configSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: Object.freeze({
    width: Object.freeze({ type: 'integer', enum: Object.freeze([8, 16]) }),
    clkSrc: Object.freeze({ type: 'integer', minimum: 0, maximum: 3 }),
    sampleCount: Object.freeze({ type: 'integer', minimum: 1, maximum: LOGIC_LIMITS.maxCaptureBytes }),
    flags: Object.freeze({ type: 'integer', minimum: 0, maximum: 3 }),
    clkParam: Object.freeze({ type: 'integer', minimum: 0, maximum: 0xffffffff }),
    patternMask: Object.freeze({ type: 'integer', minimum: 0, maximum: 0xffff }),
  }),
});

const TOOLS = Object.freeze([
  Object.freeze({
    name: LOGIC_TOOL_NAMES[0],
    description: 'Skylight Probe U5 logic session lifecycle: list, open, close, status. open/close are control; list/status read-only. 16-bit capture resets the target and closes COM23. status is the read-only reconcile path after a stop timeout.',
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: Object.freeze(['project', 'action']),
      properties: Object.freeze({
        project: projectSchema,
        action: Object.freeze({ type: 'string', enum: LOGIC_SESSION_ACTIONS }),
        sessionId: sessionIdSchema,
        deviceRef: Object.freeze({ type: 'string', minLength: 1 }),
        stableId: Object.freeze({ type: 'string', minLength: 1 }),
        serialNumber: Object.freeze({ type: 'string', minLength: 24, maxLength: 24 }),
        path: Object.freeze({ type: 'string', minLength: 1 }),
        refresh: Object.freeze({ type: 'boolean' }),
        expectedDeviceRef: Object.freeze({ type: 'string', minLength: 1 }),
        leaseId: Object.freeze({ type: 'string', minLength: 1, maxLength: 200 }),
        revision: generatedSchema,
      }),
    }),
  }),
  Object.freeze({
    name: LOGIC_TOOL_NAMES[1],
    description: 'Logic capture control: config, start_burst, start_stream, stop. Every START re-sends full CONFIG. config: width 8|16, clkSrc 0..3, sampleCount (16-bit even), bytes <=1MiB and 4-byte aligned, flags 0..3. start_stream rejects clkSrc=2. stop needs only token and is one-call fail-safe; timeout marks captureState unknown/dirty.',
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: Object.freeze(['project', 'action', 'sessionId']),
      properties: Object.freeze({
        project: projectSchema,
        action: Object.freeze({ type: 'string', enum: LOGIC_CAPTURE_ACTIONS }),
        sessionId: sessionIdSchema,
        config: configSchema,
        expectedDeviceRef: Object.freeze({ type: 'string', minLength: 1 }),
        leaseId: Object.freeze({ type: 'string', minLength: 1, maxLength: 200 }),
        revision: generatedSchema,
      }),
    }),
  }),
  Object.freeze({
    name: LOGIC_TOOL_NAMES[2],
    description: `Read logic capture data: samples (base64 + decoded samples, default ${LOGIC_LIMITS.defaultPageBytes}B max ${LOGIC_LIMITS.maxPageBytes}B, cursor bound to captureId+generation; expired => logic/cursor-expired) or events (integer cursor, max 512). Data never inlined as 1MiB. Incomplete captures remain readable with complete:false and integrity reasons.`,
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: Object.freeze(['project', 'action', 'sessionId']),
      properties: Object.freeze({
        project: projectSchema,
        action: Object.freeze({ type: 'string', enum: LOGIC_READ_ACTIONS }),
        sessionId: sessionIdSchema,
        captureId: captureIdSchema,
        generation: generatedSchema,
        cursor: Object.freeze({ type: ['string', 'integer'] }),
        afterCursor: Object.freeze({ type: 'integer', minimum: 0 }),
        offsetBytes: Object.freeze({ type: 'integer', minimum: 0 }),
        limit: Object.freeze({ type: 'integer', minimum: 1, maximum: LOGIC_LIMITS.maxPageBytes }),
        fromMs: Object.freeze({ type: 'number', minimum: 0 }),
        toMs: Object.freeze({ type: 'number', minimum: 0 }),
      }),
    }),
  }),
  Object.freeze({
    name: LOGIC_TOOL_NAMES[3],
    description: `Logic edge/measure analysis: edges (rising/falling/both, exact integer sample indices, max ${LOGIC_LIMITS.maxEdgesPage}/call) or measure (pulse high/low, period, duty per channel, sample cap ${LOGIC_LIMITS.maxMeasureSamples}). Seconds only for TIM4 (clk_src=1) or calibrated external clock; self-clock returns samples only. capture_cycles is approximate 160MHz DWT (~26.84s wrap).`,
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: Object.freeze(['project', 'action', 'sessionId']),
      properties: Object.freeze({
        project: projectSchema,
        action: Object.freeze({ type: 'string', enum: LOGIC_EDGES_ACTIONS }),
        sessionId: sessionIdSchema,
        captureId: captureIdSchema,
        generation: generatedSchema,
        channels: Object.freeze({ type: 'array', items: Object.freeze({ type: 'integer', minimum: 0, maximum: 15 }), maxItems: 16 }),
        channelMask: Object.freeze({ type: 'integer', minimum: 0, maximum: 0xffff }),
        edge: Object.freeze({ type: 'string', enum: Object.freeze(['rising', 'falling', 'both']) }),
        offsetSamples: Object.freeze({ type: 'integer', minimum: 0 }),
        sampleCount: Object.freeze({ type: 'integer', minimum: 1, maximum: LOGIC_LIMITS.maxMeasureSamples }),
        limit: Object.freeze({ type: 'integer', minimum: 1, maximum: LOGIC_LIMITS.maxEdgesPage }),
        cursor: Object.freeze({ type: 'string', minLength: 1, maxLength: 1024 }),
      }),
    }),
  }),
]);

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
const TOOLS_BY_ACTION = new Map(Object.entries(LOGIC_TOOL_ACTIONS).map(([name, action]) => [action, name]));

export { TOOLS, TOOLS as LOGIC_TOOLS, LOGIC_TOOL_NAMES, LOGIC_TOOL_ACTIONS };

export function logicToolsSerializedBytes(tools = TOOLS) {
  return Buffer.byteLength(JSON.stringify(tools), 'utf8');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeMatches(type, value) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return isPlainObject(value);
  return false;
}

function schemaProblem(schema, value, label) {
  if (value === undefined) return null;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some((type) => typeMatches(type, value))) return `argument ${label} must be ${types.join(' or ')}`;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `argument ${label} must be one of ${schema.enum.join(', ')}`;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) return `argument ${label} must be >= ${schema.minimum}`;
    if (Number.isFinite(schema.maximum) && value > schema.maximum) return `argument ${label} must be <= ${schema.maximum}`;
  }
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) return `argument ${label} is too short`;
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) return `argument ${label} is too long`;
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) return `argument ${label} has too many items`;
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = schemaProblem(schema.items, value[index], `${label}[${index}]`);
        if (problem !== null) return problem;
      }
    }
  }
  if (isPlainObject(value)) {
    for (const key of schema.required ?? []) {
      if (value[key] === undefined || value[key] === null) return `argument ${label} missing required field ${key}`;
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      const problem = schemaProblem(propertySchema, value[key], `${label}.${key}`);
      if (problem !== null) return problem;
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties ?? {}, key)) return `argument ${label}.${key} is not supported`;
      }
    }
  }
  return null;
}

function crossFieldProblem(toolName, args) {
  const action = args.action;
  if (toolName === 'logic_session') {
    if (action !== 'status' && args.refresh !== undefined) return `refresh is not supported by ${action}`;
    if (action === 'list' || action === 'open') {
      if (args.sessionId !== undefined) return `sessionId is not supported by ${action}`;
      if (args.expectedDeviceRef !== undefined || args.leaseId !== undefined || args.revision !== undefined) {
        return `preconditions are not supported by ${action}`;
      }
    }
    if (action === 'open') {
      const selectors = ['deviceRef', 'stableId', 'serialNumber', 'path'].filter((key) => args[key] !== undefined);
      if (selectors.length > 1) return 'open accepts at most one of deviceRef, stableId, serialNumber, path';
    } else {
      for (const key of ['deviceRef', 'stableId', 'serialNumber', 'path']) {
        if (args[key] !== undefined) return `${key} is only supported by open`;
      }
    }
    if (action === 'close' || action === 'status') {
      if (args.sessionId === undefined) return `${action} requires sessionId`;
    }
    if (action === 'status' && (args.expectedDeviceRef !== undefined || args.leaseId !== undefined || args.revision !== undefined)) {
      return 'status does not accept preconditions';
    }
    return null;
  }
  if (toolName === 'logic_capture') {
    if (action === 'config' && args.config === undefined) return 'config requires config';
    if (action === 'stop' && args.config !== undefined) return 'stop does not accept config';
  }
  if (toolName === 'logic_read') {
    if (action === 'samples') {
      if (args.afterCursor !== undefined) return 'afterCursor is only supported by events';
      if (args.fromMs !== undefined || args.toMs !== undefined) return 'fromMs/toMs are only supported by events';
      if (typeof args.cursor === 'number') return 'samples cursor must be an opaque string';
      if (args.limit !== undefined && args.limit > LOGIC_LIMITS.maxPageBytes) return 'samples limit exceeds maxPageBytes';
    } else {
      if (args.offsetBytes !== undefined) return 'offsetBytes is only supported by samples';
      if (typeof args.cursor === 'string') return 'events cursor must be an integer';
      if (args.limit !== undefined && args.limit > LOGIC_LIMITS.maxEventsLimit) return 'events limit exceeds maxEventsLimit';
      if (args.fromMs !== undefined && args.toMs !== undefined && args.toMs < args.fromMs) return 'toMs must be >= fromMs';
      if (args.cursor !== undefined && args.afterCursor !== undefined && args.cursor !== args.afterCursor) {
        return 'cursor and afterCursor must agree';
      }
    }
    return null;
  }
  if (toolName === 'logic_edges') {
    if (action === 'edges' && args.cursor !== undefined && decodeEdgeCursor(args.cursor) === null) {
      return 'cursor must be an opaque edge cursor from a previous page';
    }
    if (Array.isArray(args.channels)) {
      const seen = new Set();
      for (const channel of args.channels) {
        if (seen.has(channel)) return 'channels must not contain duplicates';
        seen.add(channel);
      }
    }
    if (action === 'measure') {
      if (args.edge !== undefined) return 'edge is only supported by edges';
      if (args.limit !== undefined) return 'limit is only supported by edges';
      if (args.cursor !== undefined) return 'cursor is only supported by edges';
    }
    return null;
  }
  return null;
}

export function logicToolArgumentProblem(tool, args) {
  const resolved = typeof tool === 'string' ? TOOLS_BY_NAME.get(tool) : tool;
  if (resolved === undefined) return `unknown logic tool ${typeof tool === 'string' ? tool : String(tool?.name)}`;
  if (!isPlainObject(args)) return 'arguments must be an object';
  const project = args.project;
  if (project === undefined || project === null) return 'missing required argument project';
  if (typeof project !== 'string') return 'project: projectKey must be a non-empty string';
  const projectProblem = mcpProjectKeyProblem(project);
  if (projectProblem !== null) return `project: ${projectProblem}`;
  const schema = schemaProblem(resolved.inputSchema, args, 'arguments');
  if (schema !== null) return schema;
  return crossFieldProblem(resolved.name, args);
}

export function logicToolArgumentFailure(tool, args) {
  const problem = logicToolArgumentProblem(tool, args);
  if (problem === null) return null;
  const name = typeof tool === 'string' ? tool : tool?.name;
  return {
    ok: false,
    error: {
      code: 'tool/invalid-arguments',
      message: `${String(name)}: ${problem}`,
      details: { reason: 'invalid-arguments', tool: String(name) },
    },
  };
}

/**
 * Map an action-row's RPC params (projectKey + verb + fields) to the same
 * arguments the MCP face validates, so `/rpc` has no weaker argument path.
 */
export function logicRpcArguments(action, params) {
  const toolName = TOOLS_BY_ACTION.get(action);
  if (toolName === undefined) return { toolName: null, args: null, problem: `unknown logic action ${String(action)}` };
  if (!isPlainObject(params)) return { toolName, args: null, problem: 'arguments must be an object' };
  if (params.project !== undefined) {
    return { toolName, args: null, problem: 'project is not supported by RPC; use projectKey' };
  }
  const args = { ...params };
  delete args.projectKey;
  if (typeof params.projectKey === 'string') args.project = params.projectKey;
  return { toolName, args, problem: null };
}

export function logicRpcArgumentProblem(action, params) {
  const mapped = logicRpcArguments(action, params);
  if (mapped.problem !== null) return mapped.problem;
  return logicToolArgumentProblem(mapped.toolName, mapped.args);
}

export function logicRpcRequest(toolName, args = {}) {
  const action = LOGIC_TOOL_ACTIONS[toolName];
  if (action === undefined) throw new TypeError(`unknown logic tool ${String(toolName)}`);
  if (!isPlainObject(args)) throw new TypeError('logic RPC arguments must be an object');
  const project = typeof args.project === 'string' ? args.project.trim() : undefined;
  const params = { ...args };
  delete params.project;
  if (project !== undefined) params.projectKey = project;
  return { action, params };
}

export function logicMcpError(error) {
  const source = isPlainObject(error) ? error : {};
  const mapped = { ...source };
  if (mapped.details === undefined) delete mapped.details;
  return mapped;
}

/** MCP tool result for the logic module; preserves executed/outcome evidence. */
export function logicMcpResult(result, toolName = undefined) {
  const ok = result?.ok === true;
  const payload = ok
    ? { ok: true, ...(isPlainObject(result.value) ? result.value : { value: result.value }) }
    : {
      ok: false,
      error: logicMcpError(result?.error),
      ...(result?.executed === undefined ? {} : { executed: result.executed }),
      ...(result?.outcome === undefined ? {} : { outcome: result.outcome }),
    };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(ok ? {} : { isError: true }),
  };
}
