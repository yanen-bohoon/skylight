/**
 * Independent optional MCP module for low-power analyzers (four tools).
 *
 * This tool surface is never merged into the core `TOOLS` list. When the power
 * module is disabled, the default `tools/list` response is byte-identical to
 * the baseline and none of these definitions are loaded/resident.
 *
 * Tool schemas and descriptions are generated either from the enabled profile
 * descriptor or kept profile-agnostic. No device safety range, rate range,
 * channel id, unit or filter reason is hardcoded here.
 */

import {
  POWER_CONTROL_ACTIONS,
  POWER_READ_ACTIONS,
  POWER_SESSION_ACTIONS,
  POWER_TOOL_ACTIONS,
  POWER_TOOL_NAMES,
} from './power-contract.js';
import { mcpProjectKeyProblem } from './project-scope.js';

const projectSchema = Object.freeze({
  type: 'string',
  description: 'Required literal project key.',
});

const sessionIdSchema = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 200,
  description: 'Power session id returned by power_session open/list.',
});

const leaseSchema = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 200,
});

const revisionSchema = Object.freeze({
  type: 'integer',
  minimum: 0,
});

function rateRangeOf(profile) {
  const range = profile?.safety?.rateHz;
  if (range === null || typeof range !== 'object') return null;
  if (!Number.isInteger(range.min) || !Number.isInteger(range.max) || range.max < range.min) return null;
  return range;
}

function rateSchemaOf(profile) {
  const range = rateRangeOf(profile);
  return range === null
    ? Object.freeze({ type: 'integer' })
    : Object.freeze({ type: 'integer', minimum: range.min, maximum: range.max });
}

function rateDescriptionOf(profile) {
  const range = rateRangeOf(profile);
  return range === null ? '' : ` Supported rateHz: ${range.min}..${range.max}.`;
}

function voltageRuleOf(profile) {
  const target = profile?.safety?.voltageSet;
  if (target !== null && typeof target === 'object' && Number.isInteger(target.scale) && target.scale > 0) {
    const step = Number((1 / target.scale).toFixed(6));
    const min = target.minV ?? target.minRaw / target.scale;
    const max = target.maxV ?? target.maxRaw / target.scale;
    return ` Profile range is ${min}..${max} ${target.unit ?? 'V'} with ${step} ${target.unit ?? 'V'} resolution; unrepresentable/out-of-range targets are rejected.`;
  }
  return ' Targets outside the active profile safety range or not exactly representable are rejected.';
}

function channelDescriptionOf(profile) {
  const channels = Array.isArray(profile?.channels) ? profile.channels : [];
  if (channels.length === 0) return 'profile channels';
  return channels.map((channel) => `${channel.id} (${channel.unit})`).join(', ');
}

function powerDescriptionOf(profile) {
  const power = profile?.power;
  if (power === null || typeof power !== 'object' || typeof power.unit !== 'string') {
    return 'profile-computed power';
  }
  const from = Array.isArray(power.from) && power.from.length > 0 ? ` from ${power.from.join(' * ')}` : '';
  return `computed power (${power.unit}${from})`;
}

function filterDescriptionOf(profile) {
  const reasons = Array.isArray(profile?.filterReasons) ? profile.filterReasons : [];
  return reasons.length === 0 ? '' : ` Profile filter reasons include ${reasons.join(', ')}.`;
}

/** Build the four power tools for an optional profile descriptor. */
export function createPowerTools(profile = null) {
  const rateSchema = rateSchemaOf(profile);
  const rateText = rateDescriptionOf(profile);
  const voltageRule = voltageRuleOf(profile);
  const channelText = channelDescriptionOf(profile);
  const powerText = powerDescriptionOf(profile);
  const filterText = filterDescriptionOf(profile);
  const profileText = profile?.displayName === undefined ? '' : ` Active profile: ${profile.displayName}.`;

  const definitions = [
    Object.freeze({
      name: POWER_TOOL_NAMES[0],
      description: `Low-power analyzer session lifecycle and telemetry controls. Actions: list, open, close, status, pause, resume, set_rate, voltage_upload. open performs only a read-only version handshake and never changes supply output. pause/resume/set_rate/voltage_upload only control telemetry/session state. writes are single-flight; timeout/disconnect leaves output state unknown until status reconciles.${rateText}${filterText}${profileText}`,
      inputSchema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['project', 'action']),
        properties: Object.freeze({
          project: projectSchema,
          action: Object.freeze({ type: 'string', enum: POWER_SESSION_ACTIONS }),
          sessionId: sessionIdSchema,
          deviceRef: Object.freeze({ type: 'string', minLength: 1 }),
          stableId: Object.freeze({ type: 'string', minLength: 1 }),
          path: Object.freeze({ type: 'string', minLength: 1 }),
          expectedDeviceRef: Object.freeze({ type: 'string', minLength: 1 }),
          leaseId: leaseSchema,
          revision: revisionSchema,
          expectedRevision: revisionSchema,
          refresh: Object.freeze({ type: 'boolean' }),
          rateHz: rateSchema,
          enabled: Object.freeze({ type: 'boolean' }),
          mode: Object.freeze({ type: 'string', enum: Object.freeze(['enable', 'disable', 'on', 'off']) }),
        }),
      }),
    }),
    Object.freeze({
      name: POWER_TOOL_NAMES[1],
      description: `Low-power analyzer supply output control. Actions: start, set_voltage, stop_output.${voltageRule} start/set_voltage require expectedDeviceRef plus revision or leaseId; stop_output is one-call fail-safe output-off and has no second confirmation. Commands are written only once; a timeout marks state unknown and is never retried automatically.${profileText}`,
      inputSchema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['project', 'action', 'sessionId']),
        properties: Object.freeze({
          project: projectSchema,
          action: Object.freeze({ type: 'string', enum: POWER_CONTROL_ACTIONS }),
          sessionId: sessionIdSchema,
          expectedDeviceRef: Object.freeze({ type: 'string', minLength: 1 }),
          leaseId: leaseSchema,
          revision: revisionSchema,
          expectedRevision: revisionSchema,
          voltage: Object.freeze({ type: ['string', 'number'], description: 'Target supply output as a decimal literal; profile range/resolution rules apply.' }),
        }),
      }),
    }),
    Object.freeze({
      name: POWER_TOOL_NAMES[2],
      description: `Read validated low-power analyzer samples. action:"raw" returns validated samples before bucketing; action:"buckets" returns bounded per-bucket min/max/avg/sum/count, first/last, ${channelText}, ${powerText}, time boundaries, gaps and filter counts. Widths/limits are hard-capped. Cursor expiry returns a structured power/cursor-expired error.`,
      inputSchema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['project', 'action', 'sessionId']),
        properties: Object.freeze({
          project: projectSchema,
          action: Object.freeze({ type: 'string', enum: POWER_READ_ACTIONS }),
          sessionId: sessionIdSchema,
          afterSeq: Object.freeze({ type: 'integer', minimum: 0 }),
          fromMs: Object.freeze({ type: 'number', minimum: 0 }),
          toMs: Object.freeze({ type: 'number', minimum: 0 }),
          bucketMs: Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 60000 }),
          limit: Object.freeze({ type: 'integer', minimum: 1, maximum: 4096 }),
          view: Object.freeze({ type: 'string', enum: POWER_READ_ACTIONS }),
        }),
      }),
    }),
    Object.freeze({
      name: POWER_TOOL_NAMES[3],
      description: `Read low-power analyzer frontend fact/event stream by integer ring cursor. Returns events, next cursor and oldest/newest sequence; fromMs is inclusive and toMs exclusive; expired cursor returns structured power/cursor-expired. Covers session lifecycle, discontinuities (pause/resume/rate-change/disconnect), output control and state-unknown events. Host persistent audit remains separate.${profileText}`,
      inputSchema: Object.freeze({
        type: 'object',
        additionalProperties: false,
        required: Object.freeze(['project']),
        properties: Object.freeze({
          project: projectSchema,
          action: Object.freeze({ type: 'string', enum: Object.freeze(['read']) }),
          sessionId: sessionIdSchema,
          cursor: Object.freeze({ type: 'integer', minimum: 0 }),
          afterCursor: Object.freeze({ type: 'integer', minimum: 0 }),
          fromMs: Object.freeze({ type: 'number', minimum: 0 }),
          toMs: Object.freeze({ type: 'number', minimum: 0 }),
          limit: Object.freeze({ type: 'integer', minimum: 1, maximum: 512 }),
        }),
      }),
    }),
  ];
  return Object.freeze(definitions.map((tool) => Object.freeze({
    ...tool,
    inputSchema: Object.freeze(tool.inputSchema),
  })));
}

export const POWER_TOOLS = createPowerTools(null);

export { POWER_TOOL_NAMES, POWER_TOOL_ACTIONS };
export const POWER_TOOL_DEFINITIONS_NAMES = Object.freeze(POWER_TOOLS.map((tool) => tool.name));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeMatches(type, value) {
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'object') return isPlainObject(value);
  if (type === 'array') return Array.isArray(value);
  return false;
}

function schemaValueProblem(schema, value, label) {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!types.some((type) => typeMatches(type, value))) {
    return `argument ${label} must be ${types.join(' or ')}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `argument ${label} must be one of ${schema.enum.join(', ')}`;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) return `argument ${label} must be >= ${schema.minimum}`;
    if (Number.isFinite(schema.maximum) && value > schema.maximum) return `argument ${label} must be <= ${schema.maximum}`;
    if (Number.isFinite(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum) {
      return `argument ${label} must be > ${schema.exclusiveMinimum}`;
    }
  }
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) return `argument ${label} is too short`;
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) return `argument ${label} is too long`;
  }
  for (const key of schema.required ?? []) {
    if (value[key] === undefined || value[key] === null) return `argument ${label} missing required field ${key}`;
  }
  for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
    if (value[key] === undefined) continue;
    const problem = schemaValueProblem(propertySchema, value[key], `${label}.${key}`);
    if (problem !== null) return problem;
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties ?? {}, key)) return `argument ${label}.${key} is not supported`;
    }
  }
  return null;
}

function crossFieldProblem(toolName, args) {
  const action = args.action;
  if (toolName === 'power_session') {
    if (action === 'open') {
      for (const key of ['deviceRef', 'stableId', 'path']) {
        if (args[key] !== undefined && (typeof args[key] !== 'string' || args[key].trim() === '')) {
          return `${key} must not be blank`;
        }
      }
      const selectorCount = ['deviceRef', 'stableId', 'path'].filter((key) => args[key] !== undefined).length;
      if (selectorCount > 1) return 'open accepts at most one of deviceRef, stableId, path';
      if (args.rateHz !== undefined || args.enabled !== undefined || args.mode !== undefined) {
        return 'rateHz/enabled/mode are not supported by open';
      }
    }
    if (action !== 'close' && args.expectedDeviceRef !== undefined) {
      return `expectedDeviceRef is only supported by close, not ${action}`;
    }
    if (action !== 'open' && action !== 'list' && args.sessionId === undefined) {
      return `power_session action ${action} requires sessionId`;
    }
    if (action === 'set_rate' && !Number.isSafeInteger(args.rateHz)) return 'set_rate requires integer rateHz';
    if (action === 'voltage_upload') {
      if (typeof args.enabled !== 'boolean' && args.mode === undefined) {
        return 'voltage_upload requires enabled boolean or mode';
      }
    }
    if (action !== 'set_rate' && args.rateHz !== undefined) return `rateHz is not supported by ${action}`;
    if (action !== 'voltage_upload' && (args.enabled !== undefined || args.mode !== undefined)) {
      return `enabled/mode are not supported by ${action}`;
    }
    return null;
  }
  if (toolName === 'power_control') {
    if (action === 'stop_output') {
      if (args.voltage !== undefined) return 'voltage is not supported by stop_output';
      return null;
    }
    if (args.voltage === undefined) return `${action} requires voltage`;
    if (args.expectedDeviceRef === undefined) return `${action} requires expectedDeviceRef`;
    if (args.leaseId === undefined && args.revision === undefined && args.expectedRevision === undefined) {
      return `${action} requires leaseId or revision`;
    }
    return null;
  }
  if (toolName === 'power_read') {
    if (args.view !== undefined && args.view !== args.action) return 'view must match action when supplied';
    return null;
  }
  if (toolName === 'power_events') {
    if (args.fromMs !== undefined && args.toMs !== undefined && args.toMs < args.fromMs) {
      return 'toMs must be >= fromMs';
    }
    if (args.cursor !== undefined && args.afterCursor !== undefined && args.cursor !== args.afterCursor) {
      return 'cursor and afterCursor must agree when both are supplied';
    }
    return null;
  }
  return null;
}

export function powerToolArgumentProblem(tool, args) {
  if (!isPlainObject(args)) return 'arguments must be an object';
  const project = args.project;
  if (project === undefined || project === null) return 'missing required argument project';
  if (typeof project !== 'string') return 'project: projectKey must be a non-empty string';
  const projectProblem = mcpProjectKeyProblem(project);
  if (projectProblem !== null) return `project: ${projectProblem}`;
  const schemaProblem = schemaValueProblem(tool.inputSchema, args, 'arguments');
  if (schemaProblem !== null) return schemaProblem;
  return crossFieldProblem(tool.name, args);
}

export function powerToolArgumentFailure(tool, args) {
  const problem = powerToolArgumentProblem(tool, args);
  if (problem === null) return null;
  return {
    ok: false,
    error: {
      code: 'tool/invalid-arguments',
      message: `${tool.name}: ${problem}`,
      details: { reason: 'invalid-arguments', tool: tool.name },
    },
  };
}

export function powerRpcRequest(toolName, args = {}) {
  const action = POWER_TOOL_ACTIONS[toolName];
  if (action === undefined) throw new TypeError(`unknown power tool ${String(toolName)}`);
  const source = isPlainObject(args) ? args : {};
  const project = typeof source.project === 'string' ? source.project.trim() : undefined;
  const params = { ...source };
  delete params.project;
  delete params.projectKey;
  delete params.agent;
  delete params.scope;
  if (project !== undefined) params.projectKey = project;
  return { action, params };
}

export function powerMcpError(error) {
  const source = isPlainObject(error) ? error : {};
  const mapped = { ...source };
  if (mapped.details === undefined) delete mapped.details;
  return mapped;
}

/** MCP tool result for the power module; preserves executed/outcome state evidence. */
export function powerMcpResult(result, toolName = undefined) {
  const ok = result?.ok === true;
  const payload = ok
    ? { ok: true, ...(isPlainObject(result.value) ? result.value : { value: result.value }) }
    : {
      ok: false,
      error: powerMcpError(result?.error),
      ...(result?.executed === undefined ? {} : { executed: result.executed }),
      ...(result?.outcome === undefined ? {} : { outcome: result.outcome }),
    };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(ok ? {} : { isError: true }),
  };
}

/** Measure the serialized power tool list bytes (sandbox/test budget assertions). */
export function powerToolsSerializedBytes(tools = POWER_TOOLS) {
  return Buffer.byteLength(JSON.stringify(tools), 'utf8');
}
