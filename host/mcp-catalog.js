/**
 * Pure static MCP module/tool catalog shared by Host HTTP `/mcp` and the stdio proxy.
 *
 * Properties enforced by tests:
 * - no I/O, no Host requests, no hardware enumeration, no native/WinUSB/serialport imports;
 * - `tools/list` pages depend only on the static deployment policy, never on project,
 *   binding or instantaneous hardware state;
 * - page 0 carries the frozen core 17 tool schemas (inputSchema byte-identical to mcp-face);
 *   legacy mcp-face TOOLS remains byte-exact 18418 B; catalog descriptions are compacted so
 *   the complete result and JSON-RPC response stay <= 18432 B UTF-8 JSON on every transport;
 * - module pages are fixed order, each independently bounded at 18432 B (full result/response);
 * - opaque server-side random cursors bind catalog version, enabled module set, page position
 *   and expiry; unissued/malformed/expired/corrupt/oversized/cross-policy cursors are rejected
 *   with -32602.
 */

import { TOOLS as CORE_TOOLS, TOOL_NAMES as CORE_TOOL_NAMES } from './mcp-face.js';
import { BENCH_TOOLS, BENCH_TOOL_NAMES } from './bench-mcp-face.js';
import { createPowerTools, POWER_TOOL_NAMES } from './power-mcp-face.js';
import { LOGIC_TOOLS, LOGIC_TOOL_NAMES } from './logic-mcp-face.js';

export const CATALOG_VERSION = 1;
/** Legacy mcp-face TOOLS serialization size; the legacy gate stays byte-exact at this value. */
export const LEGACY_CORE_TOOLS_BYTES = 18418;
export const MAX_PAGE_TOOLS_BYTES = 18432;
export const MAX_FULL_RESPONSE_BYTES = 18432;
export const CURSOR_MAX_LENGTH = 512;
export const CURSOR_TTL_MS = 5 * 60 * 1000;
export const JSONRPC_INVALID_PARAMS = -32602;
export const INVALID_TOOL_NAME_MESSAGE = 'invalid tool name: expected a string';

/**
 * Compact descriptions for the catalog copy of the core 17 tools. Input schemas stay
 * byte-identical to mcp-face; only free-text descriptions are shortened so the first
 * page plus nextCursor and JSON-RPC envelope fits the 18432 B hard budget. Legacy
 * mcp-face TOOLS is untouched (18418 B).
 */
const COMPACT_CORE_DESCRIPTIONS = Object.freeze({
  serial_status: 'Host status; read-only; cycles/flashes/firmware; no transport.',
  serial_list: 'List sessions; groupByWorkspace groups channels.',
  serial_open: 'Open/reuse persistent session; name/stableId optional; warnings []; offline recovers.',
  serial_write: 'Write text; CR/LF caller; project,devSessionId,text.',
  serial_read: 'Read after cursor; nextCursor; include both|text|events; maxLines; offsetBytes archive EvidenceRef.',
  serial_close: 'Close serial session; devSessionId.',
  ssh_open: 'Open SSH; name optional; profileId managed credentials; project,host,username.',
  ssh_exec: 'Run command; stdout/stderr/exitCode; project,devSessionId,command.',
  ssh_close: 'Close SSH; devSessionId.',
  serial_flash: 'BIN/ELF flash; devSessionId; ELF layout/config (no offset); BIN sourceElf; executed/exitCode/sessionRecovery; no auto-retry.',
  serial_wait: 'Wait existing session; never creates; afterCursor=event.cursor; event line+match.contains; no serial_read cursor.',
  serial_raw_read: 'Read raw RX (base64) by offset; nextOffset until eof; no host paths.',
  debug_session: 'Debug gate:SKYLIGHT_DEBUG_OPENOCD=1; token-auto; profileRef:esp32s3|stm32u5a5; elfRef.',
  debug_inspect: 'Read snapshotId or devSessionId+generation.',
  debug_control: 'Debug control; plan pure; token-auto.',
  debug_trace: 'Trace: source serial_event, streamRef, filter.contains; read nextCursor+gaps; stop idempotent.',
  debug_experiment: 'Experiment plan/start; gaps invalid; project,action,devSessionId,generation,trigger.',
});

const CORE_CATALOG_TOOLS = Object.freeze(CORE_TOOLS.map((tool) => Object.freeze({
  ...tool,
  description: COMPACT_CORE_DESCRIPTIONS[tool.name] ?? tool.description,
})));

export const CORE_PAGE_TOOLS_BYTES = Buffer.byteLength(JSON.stringify(CORE_CATALOG_TOOLS), 'utf8');

/** Legacy independent module endpoints remain compatible and expose this version marker. */
export const LEGACY_MCP_COMPATIBILITY_VERSION = 1;
export const EXTENSION_UNSUPPORTED_CODE = 'mcp/extension-unsupported';

/**
 * Widest documented power profile (PA-EMK850+) used so the static catalog carries
 * complete max-profile descriptions even when no hardware is present. Kept as pure
 * data here (not imported from the adapter) so catalog generation stays independent
 * of adapter modules.
 */
export const POWER_MAX_PROFILE = Object.freeze({
  id: 'pa-emk850-plus',
  displayName: 'PA-EMK850+',
  channels: Object.freeze([
    Object.freeze({ id: 'current', unit: 'mA' }),
    Object.freeze({ id: 'voltage', unit: 'V' }),
  ]),
  power: Object.freeze({ unit: 'mW', from: Object.freeze(['voltage', 'current']) }),
  safety: Object.freeze({
    rateHz: Object.freeze({ min: 1, max: 10_000, default: 100 }),
    voltageSet: Object.freeze({
      unit: 'V',
      scale: 10,
      precision: 0,
      minRaw: 0,
      maxRaw: 200,
      minV: 0,
      maxV: 20,
    }),
  }),
  filterReasons: Object.freeze(['zero-voltage-glitch']),
});

const BENCH_BY_NAME = new Map(BENCH_TOOLS.map((tool) => [tool.name, tool]));
const POWER_TOOLS = createPowerTools(POWER_MAX_PROFILE);
const POWER_BY_NAME = new Map(POWER_TOOLS.map((tool) => [tool.name, tool]));
const LOGIC_BY_NAME = new Map(LOGIC_TOOLS.map((tool) => [tool.name, tool]));

/**
 * Deployment policy: static module enablement independent of hardware/project state.
 * Module page ids are ordered; each page belongs to one family.
 */
export const MODULE_ORDER = Object.freeze([
  'bench-list',
  'bench-resolve',
  'bench-bind',
  'power',
  'logic',
]);

export const MODULES = Object.freeze({
  'bench-list': Object.freeze({
    id: 'bench-list',
    policyKey: 'benchList',
    family: 'bench',
    tools: Object.freeze([BENCH_BY_NAME.get('bench_list')]),
  }),
  'bench-resolve': Object.freeze({
    id: 'bench-resolve',
    policyKey: 'benchResolve',
    family: 'bench',
    tools: Object.freeze([BENCH_BY_NAME.get('bench_resolve'), BENCH_BY_NAME.get('bench_identify')]),
  }),
  'bench-bind': Object.freeze({
    id: 'bench-bind',
    policyKey: 'benchBind',
    family: 'bench',
    tools: Object.freeze([BENCH_BY_NAME.get('bench_bind'), BENCH_BY_NAME.get('bench_unbind')]),
  }),
  power: Object.freeze({
    id: 'power',
    policyKey: 'power',
    family: 'power',
    tools: POWER_TOOLS,
  }),
  logic: Object.freeze({
    id: 'logic',
    policyKey: 'logic',
    family: 'logic',
    tools: LOGIC_TOOLS,
  }),
});

const POLICY_KEYS = Object.freeze(['benchList', 'benchResolve', 'benchBind', 'power', 'logic']);

/**
 * Default deployment exposes only the core 17 tools. bench_list requires an explicitly
 * wired read-only bench service; with no production wiring it is opt-in (SKYLIGHT_BENCH_LIST=1)
 * and never claimed available by default. bench_resolve/identify/bind/unbind and power/logic
 * stay absent and calls fail closed.
 */
export const DEFAULT_DEPLOYMENT_POLICY = Object.freeze({
  benchList: false,
  benchResolve: false,
  benchBind: false,
  power: false,
  logic: false,
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function policyKeyFor(name) {
  if (POLICY_KEYS.includes(name)) return name;
  for (const moduleId of MODULE_ORDER) {
    if (moduleId === name) return MODULES[moduleId].policyKey;
  }
  return null;
}

/** Normalize deployment policy input (policy keys or module ids); unknown keys are ignored. */
export function normalizeDeploymentPolicy(input = undefined) {
  const out = { ...DEFAULT_DEPLOYMENT_POLICY };
  if (input === undefined || input === null) return Object.freeze(out);
  if (!isPlainObject(input)) return Object.freeze(out);
  const apply = (key, value) => {
    if (typeof value !== 'boolean') return;
    const policyKey = policyKeyFor(key);
    if (policyKey !== null) out[policyKey] = value;
  };
  for (const key of [...POLICY_KEYS, ...MODULE_ORDER]) {
    if (Object.hasOwn(input, key)) apply(key, input[key]);
  }
  if (Array.isArray(input.modules)) {
    const enabled = new Set();
    for (const entry of input.modules) {
      const policyKey = typeof entry === 'string' ? policyKeyFor(entry) : null;
      if (policyKey !== null) enabled.add(policyKey);
    }
    for (const policyKey of POLICY_KEYS) out[policyKey] = enabled.has(policyKey);
  } else if (isPlainObject(input.modules)) {
    for (const key of [...POLICY_KEYS, ...MODULE_ORDER]) {
      if (Object.hasOwn(input.modules, key)) apply(key, input.modules[key]);
    }
  }
  return Object.freeze(out);
}

/** Deployment policy derived from explicit Host flags / environment flags. */
export function deploymentPolicyFromEnv(env = {}, flags = {}) {
  const input = {};
  if (env?.SKYLIGHT_BENCH_LIST === '1') input.benchList = true;
  if (env?.SKYLIGHT_BENCH_LIST === '0') input.benchList = false;
  if (env?.SKYLIGHT_BENCH_RESOLVE === '1') input.benchResolve = true;
  if (env?.SKYLIGHT_BENCH_BIND === '1') input.benchBind = true;
  if (env?.SKYLIGHT_POWER_MCP === '1') input.power = true;
  if (env?.SKYLIGHT_LOGIC_MCP === '1') input.logic = true;
  if (typeof flags.powerMcp === 'boolean') input.power = flags.powerMcp;
  if (typeof flags.logicMcp === 'boolean') input.logic = flags.logicMcp;
  if (flags.deploymentPolicy !== undefined && flags.deploymentPolicy !== null) {
    return normalizeDeploymentPolicy(flags.deploymentPolicy);
  }
  return normalizeDeploymentPolicy(input);
}

export function enabledModuleIds(policy = DEFAULT_DEPLOYMENT_POLICY) {
  const resolved = normalizeDeploymentPolicy(policy);
  return MODULE_ORDER.filter((moduleId) => resolved[MODULES[moduleId].policyKey] === true);
}

/** Fixed page list for a policy: core first, then enabled module pages in MODULE_ORDER. */
export function catalogPages(policy = DEFAULT_DEPLOYMENT_POLICY) {
  const pages = [{ moduleId: 'core', family: 'core', tools: CORE_CATALOG_TOOLS }];
  for (const moduleId of enabledModuleIds(policy)) {
    const module = MODULES[moduleId];
    pages.push({ moduleId, family: module.family, tools: module.tools });
  }
  return pages;
}

const ALL_EXTENSION_TOOLS = new Map();
for (const moduleId of MODULE_ORDER) {
  const module = MODULES[moduleId];
  for (const tool of module.tools) {
    ALL_EXTENSION_TOOLS.set(tool.name, Object.freeze({
      name: tool.name,
      tool,
      moduleId,
      policyKey: module.policyKey,
      family: module.family,
    }));
  }
}

export function extensionToolEntry(name) {
  return ALL_EXTENSION_TOOLS.get(name) ?? null;
}

export const ALL_EXTENSION_TOOL_NAMES = Object.freeze([...ALL_EXTENSION_TOOLS.keys()]);

export function catalogTool(name) {
  return CORE_TOOLS.find((tool) => tool.name === name) ?? ALL_EXTENSION_TOOLS.get(name)?.tool ?? null;
}

export function isCoreToolName(name) {
  return CORE_TOOL_NAMES.includes(name);
}

export function isExtensionToolName(name) {
  return ALL_EXTENSION_TOOLS.has(name);
}

const CURSOR_TOKEN_PATTERN = /^c1\.[A-Za-z0-9_-]{16}$/u;
const CURSOR_TOKEN_BYTES = 12;
const CURSOR_MAX_RECORDS = 2048;
const cursorRecords = new Map();

function moduleSetToken(policy) {
  return `core+${enabledModuleIds(policy).join(',')}`;
}

function cursorError(reason, message) {
  return Object.freeze({
    ok: false,
    error: Object.freeze({
      code: JSONRPC_INVALID_PARAMS,
      message,
      details: Object.freeze({ reason }),
    }),
  });
}

function pruneCursorRecords(at) {
  for (const [token, record] of cursorRecords) {
    if (Number.isFinite(at) && at > record.expiresAt) cursorRecords.delete(token);
  }
  while (cursorRecords.size >= CURSOR_MAX_RECORDS) {
    const oldest = cursorRecords.keys().next().value;
    cursorRecords.delete(oldest);
  }
}

function randomCursorToken() {
  const bytes = new Uint8Array(CURSOR_TOKEN_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  return `c1.${Buffer.from(bytes).toString('base64url')}`;
}

function decodeCursor(cursor, policy, now) {
  if (typeof cursor !== 'string') return cursorError('invalid-cursor', 'invalid cursor');
  if (cursor.length === 0 || cursor.length > CURSOR_MAX_LENGTH) {
    return cursorError('cursor-length', 'invalid cursor: length out of bounds');
  }
  if (!CURSOR_TOKEN_PATTERN.test(cursor)) return cursorError('corrupt-cursor', 'invalid cursor');
  const record = cursorRecords.get(cursor);
  if (record === undefined) return cursorError('corrupt-cursor', 'invalid cursor');
  if (record.version !== CATALOG_VERSION) {
    cursorRecords.delete(cursor);
    return cursorError('cursor-version', 'invalid cursor: catalog version mismatch');
  }
  if (record.moduleSet !== moduleSetToken(policy)) {
    return cursorError('cursor-module-set', 'invalid cursor: catalog module set changed');
  }
  if (!Number.isFinite(now) || now > record.expiresAt) {
    cursorRecords.delete(cursor);
    return cursorError('cursor-expired', 'invalid cursor: expired');
  }
  return { ok: true, pageIndex: record.pageIndex };
}

function issueCursor(policy, pageIndex, now) {
  const at = Number.isFinite(now) ? now : Date.now();
  pruneCursorRecords(at);
  let token;
  do {
    token = randomCursorToken();
  } while (cursorRecords.has(token));
  cursorRecords.set(token, Object.freeze({
    version: CATALOG_VERSION,
    moduleSet: moduleSetToken(policy),
    pageIndex,
    expiresAt: Math.trunc(at) + CURSOR_TTL_MS,
  }));
  if (token.length > CURSOR_MAX_LENGTH) throw new RangeError('cursor exceeds maximum length');
  return token;
}

/**
 * Shared tool-name gate for Host `/mcp`, legacy module endpoints and the stdio proxy.
 * Non-string names (including objects that cannot be stringified) are rejected with a
 * fixed -32602 message instead of throwing.
 */
export function toolNameOf(params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return null;
  const name = params.name;
  return typeof name === 'string' ? name : null;
}

/**
 * One `tools/list` page.
 * @returns {{ ok: true, result: { tools: readonly object[], nextCursor?: string } } | { ok: false, error: object }}
 */
export function toolsListPage({
  cursor = undefined,
  policy = DEFAULT_DEPLOYMENT_POLICY,
  now = Date.now(),
} = {}) {
  const resolvedPolicy = normalizeDeploymentPolicy(policy);
  const pages = catalogPages(resolvedPolicy);
  const clock = Number.isFinite(now) ? now : Date.now();
  let pageIndex = 0;
  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor, resolvedPolicy, clock);
    if (!decoded.ok) return decoded;
    pageIndex = decoded.pageIndex;
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 1 || pageIndex >= pages.length) {
      return cursorError('cursor-position', 'invalid cursor: page position out of range');
    }
  }
  const page = pages[pageIndex];
  const result = { tools: page.tools };
  if (pageIndex + 1 < pages.length) {
    result.nextCursor = issueCursor(resolvedPolicy, pageIndex + 1, clock);
  }
  return Object.freeze({ ok: true, result: Object.freeze(result) });
}

/** Measure every page: tools array bytes and full result bytes including nextCursor. */
export function measureCatalogPages({
  policy = { ...DEFAULT_DEPLOYMENT_POLICY, benchList: true, benchResolve: true, benchBind: true, power: true, logic: true },
  now = 1_760_000_000_000,
} = {}) {
  const resolvedPolicy = normalizeDeploymentPolicy(policy);
  const pages = catalogPages(resolvedPolicy);
  const rows = [];
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const toolsBytes = Buffer.byteLength(JSON.stringify(page.tools), 'utf8');
    const result = { tools: page.tools };
    if (index + 1 < pages.length) result.nextCursor = issueCursor(resolvedPolicy, index + 1, now);
    const fullResultBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const fullResponseBytes = Buffer.byteLength(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result,
    }), 'utf8');
    rows.push(Object.freeze({
      moduleId: page.moduleId,
      toolCount: page.tools.length,
      toolsBytes,
      fullResultBytes,
      fullResponseBytes,
      hasNextCursor: index + 1 < pages.length,
    }));
  }
  return Object.freeze(rows);
}

/** Static catalog summary for diagnostics (no I/O). */
export function catalogSummary(policy = DEFAULT_DEPLOYMENT_POLICY) {
  return Object.freeze({
    catalogVersion: CATALOG_VERSION,
    coreToolCount: CORE_TOOL_NAMES.length,
    coreBytes: CORE_PAGE_TOOLS_BYTES,
    modules: Object.freeze(enabledModuleIds(policy)),
    extensionToolCount: ALL_EXTENSION_TOOLS.size,
    benchToolNames: BENCH_TOOL_NAMES,
    powerToolNames: POWER_TOOL_NAMES,
    logicToolNames: LOGIC_TOOL_NAMES,
  });
}
