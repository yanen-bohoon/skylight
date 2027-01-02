/**
 * Static MCP schemas for the five bench tools (P3 catalog phase).
 *
 * Pure data + pure validation only: no I/O, no registry, no discovery service, no
 * native module. Host and stdio proxy share these definitions through
 * `host/mcp-catalog.js`. Handlers for identify/bind/unbind land in later
 * packages; their schemas are frozen here so budget and contract drift is caught
 * before exposure.
 */

import { mcpProjectKeyProblem } from './project-scope.js';
import {
  BINDABLE_CHANNEL_ROLES,
  TARGET_PROFILES,
  TRUSTED_IDENTITY_SOURCES,
} from './bench-contract.js';
import { BENCH_AUDIT_ACTION_LIST, BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION } from './bench-audit-actions.js';

export { BENCH_AUDIT_ACTION_LIST, BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION };

export const BENCH_TOOL_NAMES = Object.freeze([
  'bench_list',
  'bench_resolve',
  'bench_identify',
  'bench_bind',
  'bench_unbind',
]);

/** Stable extension error codes (unknown names stay JSON-RPC -32602). */
export const BENCH_MCP_ERROR_CODES = Object.freeze({
  MODULE_DISABLED: 'mcp/module-disabled',
  TOOL_NOT_IMPLEMENTED: 'mcp/tool-not-implemented',
  EXTENSION_UNSUPPORTED: 'mcp/extension-unsupported',
  NOT_FOUND: 'bench/not-found',
  OFFLINE: 'bench/offline',
  DISCOVERY_UNAVAILABLE: 'bench/discovery-unavailable',
});

/** item345/HNQ: Bench never locks out legacy non-Bench workflows. */
export const BENCH_LEGACY_PASS_THROUGH_DESCRIPTION = 'Bench is a permissive convenience directory: '
  + 'unbound bare devices can keep using auditable legacy non-Bench params.';
export const BENCH_TOOL_PHASE = Object.freeze({
  IMPLEMENTED: 'p3-implemented',
  PLACEHOLDER: 'p3-placeholder',
});

/**
 * Private symbol used by Host's authoritative bench_list gate to emit whitelisted
 * redacted rejection audits through an injected bench service without adding
 * enumerable properties to the read-only service surface.
 */
export const BENCH_REJECTION_AUDIT_SYMBOL = Symbol('skylight.bench.recordRejectionAudit');

const projectSchema = Object.freeze({
  type: 'string',
  description: 'Required literal project key.',
});

const benchIdSchema = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 64,
  pattern: '^bench-[0-9a-f]{32}$',
});

const expectedRevisionSchema = Object.freeze({ type: 'integer', minimum: 0 });

const refSchema = Object.freeze({ type: 'string', minLength: 1, maxLength: 256 });

const bindingSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['role', 'stableDeviceId', 'identitySource'],
  properties: {
    role: { type: 'string', enum: BINDABLE_CHANNEL_ROLES },
    stableDeviceId: { type: 'string', minLength: 1, maxLength: 256 },
    identitySource: { type: 'string', enum: TRUSTED_IDENTITY_SOURCES },
    deviceRef: refSchema,
    probeRef: refSchema,
    credentialRef: { type: 'string', minLength: 1, maxLength: 256, pattern: '^credref:v1:[A-Za-z0-9_-]{8,128}$' },
    hostRef: { type: 'string', minLength: 1, maxLength: 64 },
    hostKeyFingerprint: { type: 'string', minLength: 1, maxLength: 256 },
    vendorId: { type: 'string', pattern: '^[0-9A-Fa-f]{4}$' },
    productId: { type: 'string', pattern: '^[0-9A-Fa-f]{4}$' },
  },
});

const BENCH_DEFINITIONS = [
  {
    name: 'bench_list',
    phase: BENCH_TOOL_PHASE.IMPLEMENTED,
    description: 'Read-only project bench inventory: bound benches and observed candidates with per-channel '
      + 'liveState, verified/unverified capabilities, executable actions, preconditions and reasons. Redacted; '
      + 'never opens devices, creates sessions, writes bindings or identifies targets. '
      + BENCH_LEGACY_PASS_THROUGH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['project'],
      properties: { project: projectSchema },
    },
  },
  {
    name: 'bench_resolve',
    phase: BENCH_TOOL_PHASE.IMPLEMENTED,
    description: 'Read-only lookup returns benchId, bindingRevision, role (default target), profileRef, deviceRef '
      + 'and optional online probeRef. Channel roles require an online binding. Omit benchId to auto-resolve the current project\'s unique online Bench; '
      + 'if two or more benches exist or ambiguity is detected, returns a structured ambiguity error and never '
      + 'blind-picks. ' + BENCH_LEGACY_PASS_THROUGH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['project'],
      properties: {
        project: projectSchema,
        benchId: benchIdSchema,
        role: { type: 'string', enum: ['target', ...BINDABLE_CHANNEL_ROLES] },
      },
    },
  },
  {
    name: 'bench_identify',
    phase: BENCH_TOOL_PHASE.PLACEHOLDER,
    description: 'P3 placeholder (handler not implemented in this package; calls fail closed with '
      + 'mcp/tool-not-implemented). Planned read-only candidate identification evidence for one observed '
      + 'candidate; never opens a debug session, resets/halts the target, writes claims or bindings. Returns '
      + 'bench/target-unverified when no verified zero-side-effect backend exists. '
      + BENCH_LEGACY_PASS_THROUGH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'candidateId'],
      properties: {
        project: projectSchema,
        candidateId: { type: 'string', minLength: 1, maxLength: 256 },
        profileRef: { type: 'string', enum: TARGET_PROFILES },
        probeRef: refSchema,
      },
    },
  },
  {
    name: 'bench_bind',
    phase: BENCH_TOOL_PHASE.PLACEHOLDER,
    description: 'P3 placeholder (handler not implemented in this package; calls fail closed with '
      + 'mcp/tool-not-implemented). Planned bind of observed candidates to the current project bench with CAS '
      + 'expectedRevision (new bench requires 0; update requires benchId + current revision). Host issues '
      + 'hostEvidence from the current read-only observation and authorizes via project token; client-supplied '
      + 'evidence/keys/passwords are rejected. Roles are bindable channels only. '
      + BENCH_LEGACY_PASS_THROUGH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'expectedRevision', 'targetId', 'alias', 'profileRef', 'bindings'],
      properties: {
        project: projectSchema,
        benchId: benchIdSchema,
        expectedRevision: expectedRevisionSchema,
        targetId: { type: 'string', minLength: 3, maxLength: 256 },
        alias: { type: 'string', minLength: 1, maxLength: 64 },
        profileRef: { type: 'string', enum: TARGET_PROFILES },
        bindings: { type: 'array', minItems: 1, maxItems: 8, items: bindingSchema },
      },
    },
  },
  {
    name: 'bench_unbind',
    phase: BENCH_TOOL_PHASE.PLACEHOLDER,
    description: 'P3 placeholder (handler not implemented in this package; calls fail closed with '
      + 'mcp/tool-not-implemented). Planned removal of one bench record from the current project with CAS '
      + 'expectedRevision; requires benchId and the current binding revision. Only the current project is '
      + 'touched; other projects are never modified and their keys are never disclosed. '
      + BENCH_LEGACY_PASS_THROUGH_DESCRIPTION,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['project', 'benchId', 'expectedRevision'],
      properties: {
        project: projectSchema,
        benchId: benchIdSchema,
        expectedRevision: expectedRevisionSchema,
      },
    },
  },
];

export const BENCH_TOOLS = Object.freeze(BENCH_DEFINITIONS.map((tool) => Object.freeze({
  ...tool,
  inputSchema: Object.freeze(tool.inputSchema),
})));

export const BENCH_TOOLS_BY_NAME = new Map(BENCH_TOOLS.map((tool) => [tool.name, tool]));

const TYPES = Object.freeze({
  string: (value) => typeof value === 'string',
  integer: (value) => Number.isSafeInteger(value),
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value),
});

function schemaProblem(schema, value, label) {
  if (value === undefined) return null;
  if (schema.type !== undefined && TYPES[schema.type] !== undefined && !TYPES[schema.type](value)) {
    return `argument ${label} must be ${schema.type}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `argument ${label} must be one of ${schema.enum.join(', ')}`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) return `argument ${label} must be >= ${schema.minimum}`;
    if (Number.isFinite(schema.maximum) && value > schema.maximum) return `argument ${label} must be <= ${schema.maximum}`;
  }
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) return `argument ${label} is too short`;
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) return `argument ${label} is too long`;
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
      return `argument ${label} does not match the required format`;
    }
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) return `argument ${label} must have at least ${schema.minItems} items`;
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) return `argument ${label} must have at most ${schema.maxItems} items`;
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = schemaProblem(schema.items, value[index], `${label}[${index}]`);
        if (problem !== null) return problem;
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (schema.type !== 'object' && schema.properties === undefined) return null;
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key) || value[key] === undefined || value[key] === null) return `argument ${label} missing required field ${key}`;
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(value, key)) continue;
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
  if (toolName === 'bench_bind') {
    const seenStable = new Set();
    const seenRole = new Set();
    for (const binding of args.bindings) {
      if (seenStable.has(binding.stableDeviceId)) return 'bindings must not repeat stableDeviceId';
      if (seenRole.has(binding.role)) return 'bindings must not repeat role';
      seenStable.add(binding.stableDeviceId);
      seenRole.add(binding.role);
      if (binding.role === 'ssh') {
        if (binding.credentialRef === undefined) return 'ssh binding requires credentialRef';
        if (binding.hostRef === undefined || binding.hostKeyFingerprint === undefined) {
          return 'ssh binding requires hostRef and hostKeyFingerprint';
        }
      }
    }
  }
  return null;
}

// Resolve selectors are scalars. Capture descriptors before validation so neither
// inherited fields nor later changes during asynchronous discovery can select a bench.
function resolveSnapshot(args, projectKey) {
  try {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
    const prototype = Object.getPrototypeOf(args);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const snapshot = Object.create(null);
    for (const key of Reflect.ownKeys(args)) {
      const descriptor = Object.getOwnPropertyDescriptor(args, key);
      if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return null;
      snapshot[key] = descriptor.value;
    }
    if (!Object.hasOwn(snapshot, 'project')) snapshot.project = projectKey;
    if (typeof snapshot.project === 'string') snapshot.project = snapshot.project.trim();
    return Object.freeze(snapshot);
  } catch {
    return null;
  }
}

function argumentProblem(toolOrName, args) {
  const tool = typeof toolOrName === 'string' ? BENCH_TOOLS_BY_NAME.get(toolOrName) : toolOrName;
  if (tool === undefined) return `unknown bench tool ${String(toolOrName)}`;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  const project = Object.hasOwn(args, 'project') ? args.project : undefined;
  if (project === undefined || project === null) return 'missing required argument project';
  if (typeof project !== 'string') return 'project: projectKey must be a non-empty string';
  const projectProblem = mcpProjectKeyProblem(project);
  if (projectProblem !== null) return `project: ${projectProblem}`;
  const problem = schemaProblem(tool.inputSchema, args, 'arguments');
  if (problem !== null) return problem;
  if (Object.hasOwn(args, 'hostEvidence')) return 'argument arguments.hostEvidence is not supported';
  return crossFieldProblem(tool.name, args);
}

export function benchToolArgumentProblem(toolOrName, args) {
  const name = typeof toolOrName === 'string' ? toolOrName : toolOrName?.name;
  return argumentProblem(toolOrName, name === 'bench_resolve' ? resolveSnapshot(args) : args);
}

export function parseBenchResolveArguments(args, projectKey) {
  const snapshot = resolveSnapshot(args, projectKey);
  const problem = argumentProblem('bench_resolve', snapshot);
  if (problem !== null) return argumentFailure('bench_resolve', problem);
  if (projectKey !== undefined && snapshot.project !== projectKey) {
    return argumentFailure('bench_resolve', 'project does not match projectKey');
  }
  return { ok: true, value: snapshot };
}

export function benchToolArgumentFailure(toolOrName, args) {
  const problem = benchToolArgumentProblem(toolOrName, args);
  if (problem === null) return null;
  return argumentFailure(typeof toolOrName === 'string' ? toolOrName : toolOrName?.name, problem);
}

function argumentFailure(tool, problem) {
  return {
    ok: false,
    error: {
      code: 'tool/invalid-arguments',
      message: `${String(tool)}: ${problem}`,
      details: { reason: 'invalid-arguments', tool: String(tool) },
    },
  };
}

/** Map a bench tool call to its future Host RPC request shape (identity fields stripped). */
export function benchRpcRequest(toolName, args = {}) {
  if (!BENCH_TOOLS_BY_NAME.has(toolName)) throw new TypeError(`unknown bench tool ${String(toolName)}`);
  const source = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const project = typeof source.project === 'string' ? source.project.trim() : undefined;
  const params = { ...source };
  delete params.project;
  delete params.projectKey;
  delete params.agent;
  delete params.scope;
  if (project !== undefined) params.projectKey = project;
  return { action: `bench.${toolName.slice('bench_'.length)}`, params };
}

export function benchToolsSerializedBytes(tools = BENCH_TOOLS) {
  return Buffer.byteLength(JSON.stringify(tools), 'utf8');
}
