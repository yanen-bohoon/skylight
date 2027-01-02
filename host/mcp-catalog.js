/**
 * Pure static MCP module/tool catalog shared by Host HTTP `/mcp` and the stdio proxy.
 *
 * Properties enforced by tests:
 * - no I/O, no Host requests, no hardware enumeration, no native/WinUSB/serialport imports;
 * - `tools/list` pages depend only on the static deployment policy, never on project,
 *   binding or instantaneous hardware state;
 * - page 0 carries the frozen core 17 tool objects byte-identical to legacy mcp-face TOOLS
 *   (JSON.stringify(tools) === 18418 B <= 18432 B);
 * - per-page budget is decomposed explicitly and pinned in scripts/perf/catalog-baseline.json:
 *   1) tools array <= 18432 B (core = 18418 B; all extension pages <= 4812 B),
 *   2) result object (tools + optional nextCursor, excluding caller-echoed JSON-RPC id):
 *      default core page = 18428 B <= 18432 B; multi-page core = 18463 B <= 18477 B
 *      (18432 + 45 B fixed result/cursor wrapper); all extension pages <= 4857 B <= 18432 B,
 *   3) full JSON-RPC wire response = fullResultBytes + 33 B envelope (+ 1 B stdio LF)
 *      + Buffer.byteLength(JSON.stringify(id), 'utf8'); standard short id (id=1):
 *      default core = 18462 B HTTP / 18463 B stdio, all-policy core = 18497 B HTTP / 18498 B stdio,
 *      all extension pages <= 4891 B HTTP / 4892 B stdio (<= 18432 B even with 128-CJK or 512-ASCII id);
 * - opaque server-side random cursors are stored in an instance-owned cursor store (never a
 *   module-global Map) binding catalog version, enabled module set, page position and expiry;
 *   unissued/cross-instance/malformed/expired/corrupt/oversized/cross-policy cursors are rejected
 *   with -32602.
 */

import { TOOLS as CORE_TOOLS, TOOL_NAMES as CORE_TOOL_NAMES } from './mcp-face.js';
import { BENCH_TOOLS, BENCH_TOOL_NAMES } from './bench-mcp-face.js';
import { createPowerTools, POWER_TOOL_NAMES } from './power-mcp-face.js';
import { LOGIC_TOOLS, LOGIC_TOOL_NAMES } from './logic-mcp-face.js';

export const CATALOG_VERSION = 1;
/** Legacy mcp-face TOOLS serialization size; core page 0 stays byte-exact at this value. */
export const LEGACY_CORE_TOOLS_BYTES = 18418;
/** Hard 18 KiB cap on JSON.stringify(page.tools) for every catalog page. */
export const MAX_PAGE_TOOLS_BYTES = 18432;
/** Opaque cursor token length (`c1.` + 16 base64url chars from 12 random bytes). */
export const CURSOR_TOKEN_LENGTH = 19;
/** Exact JSON wrapper overhead for `{"tools":...}` without nextCursor. */
export const RESULT_METADATA_NO_CURSOR_BYTES = 10;
/** Exact JSON wrapper overhead for `{"tools":...,"nextCursor":"c1.<16>"}`. */
export const RESULT_METADATA_WITH_CURSOR_BYTES = 45;
/** Hard cap on `JSON.stringify(result)` (tools + optional nextCursor, excluding caller-echoed id). */
export const MAX_PAGE_RESULT_BYTES = MAX_PAGE_TOOLS_BYTES + RESULT_METADATA_WITH_CURSOR_BYTES;
/** Fixed UTF-8 bytes of `{"jsonrpc":"2.0","id":,"result":}` excluding the serialized caller id. */
export const JSONRPC_ENVELOPE_BASE_BYTES = 33;
/** Trailing newline byte added by stdio line framing. */
export const STDIO_LINE_DELIMITER_BYTES = 1;
/** Standard short numeric id (`id: 1`) serialized byte length. */
export const STANDARD_ID_JSON_BYTES = 1;
/** Hard cap on full HTTP JSON-RPC response for standard short id (`id: 1`). */
export const MAX_STANDARD_RESPONSE_BYTES = MAX_PAGE_RESULT_BYTES + JSONRPC_ENVELOPE_BASE_BYTES + STANDARD_ID_JSON_BYTES;
export const CURSOR_MAX_LENGTH = 512;
export const CURSOR_TTL_MS = 5 * 60 * 1000;
export const JSONRPC_INVALID_PARAMS = -32602;
export const INVALID_TOOL_NAME_MESSAGE = 'invalid tool name: expected a string';

export const CORE_PAGE_TOOLS_BYTES = Buffer.byteLength(JSON.stringify(CORE_TOOLS), 'utf8');

/** Serialized UTF-8 byte length of a JSON-RPC request/response `id` (defaults to null if undefined). */
export function jsonRpcIdBytes(id) {
  const serialized = JSON.stringify(id === undefined ? null : id);
  return Buffer.byteLength(serialized ?? 'null', 'utf8');
}

/**
 * Deterministic wire response byte ceiling for a `tools/list` response given the caller's
 * echoed JSON-RPC `id` and transport framing (HTTP vs stdio LF).
 */
export function maxResponseBytesForId(id, { stdio = false } = {}) {
  return MAX_PAGE_RESULT_BYTES
    + JSONRPC_ENVELOPE_BASE_BYTES
    + (stdio ? STDIO_LINE_DELIMITER_BYTES : 0)
    + jsonRpcIdBytes(id);
}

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

/** Fixed page list for a policy: core first (byte-identical to legacy TOOLS), then enabled module pages in MODULE_ORDER. */
export function catalogPages(policy = DEFAULT_DEPLOYMENT_POLICY) {
  const pages = [{ moduleId: 'core', family: 'core', tools: CORE_TOOLS }];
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

/**
 * Instance-scoped cursor store owned by one Host server or MCP proxy instance.
 * Cursors issued by one store are never valid in another store, and `clear()` invalidates
 * all outstanding cursors when the owning instance closes.
 */
export function createCatalogCursorStore({ maxRecords = CURSOR_MAX_RECORDS } = {}) {
  const records = new Map();
  const cap = Number.isSafeInteger(maxRecords) && maxRecords > 0 ? maxRecords : CURSOR_MAX_RECORDS;
  return Object.freeze({
    records,
    cap,
    clear() { records.clear(); },
    size() { return records.size; },
  });
}

function isCursorStore(value) {
  return value !== null && typeof value === 'object'
    && value.records instanceof Map
    && Number.isSafeInteger(value.cap) && value.cap > 0;
}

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

function pruneCursorRecords(store, at) {
  const { records, cap } = store;
  for (const [token, record] of records) {
    if (Number.isFinite(at) && at > record.expiresAt) records.delete(token);
  }
  while (records.size >= cap) {
    const oldest = records.keys().next().value;
    records.delete(oldest);
  }
}

function randomCursorToken() {
  const bytes = new Uint8Array(CURSOR_TOKEN_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  return `c1.${Buffer.from(bytes).toString('base64url')}`;
}

function decodeCursor(cursor, policy, now, store) {
  if (typeof cursor !== 'string') return cursorError('invalid-cursor', 'invalid cursor');
  if (cursor.length === 0 || cursor.length > CURSOR_MAX_LENGTH) {
    return cursorError('cursor-length', 'invalid cursor: length out of bounds');
  }
  if (!CURSOR_TOKEN_PATTERN.test(cursor)) return cursorError('corrupt-cursor', 'invalid cursor');
  if (!isCursorStore(store)) return cursorError('corrupt-cursor', 'invalid cursor');
  const record = store.records.get(cursor);
  if (record === undefined) return cursorError('corrupt-cursor', 'invalid cursor');
  if (record.version !== CATALOG_VERSION) {
    store.records.delete(cursor);
    return cursorError('cursor-version', 'invalid cursor: catalog version mismatch');
  }
  if (record.moduleSet !== moduleSetToken(policy)) {
    return cursorError('cursor-module-set', 'invalid cursor: catalog module set changed');
  }
  if (!Number.isFinite(now) || now > record.expiresAt) {
    store.records.delete(cursor);
    return cursorError('cursor-expired', 'invalid cursor: expired');
  }
  return { ok: true, pageIndex: record.pageIndex };
}

function issueCursor(policy, pageIndex, now, store) {
  const targetStore = isCursorStore(store) ? store : createCatalogCursorStore();
  const at = Number.isFinite(now) ? now : Date.now();
  pruneCursorRecords(targetStore, at);
  let token;
  do {
    token = randomCursorToken();
  } while (targetStore.records.has(token));
  targetStore.records.set(token, Object.freeze({
    version: CATALOG_VERSION,
    moduleSet: moduleSetToken(policy),
    pageIndex,
    expiresAt: Math.trunc(at) + CURSOR_TTL_MS,
  }));
  if (token.length !== CURSOR_TOKEN_LENGTH || token.length > CURSOR_MAX_LENGTH) {
    throw new RangeError('cursor length mismatch');
  }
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
 * Callers that support multi-page cursor continuity MUST pass an instance-owned `cursorStore`
 * created by `createCatalogCursorStore()`; omitting it rejects any supplied cursor.
 * @returns {{ ok: true, result: { tools: readonly object[], nextCursor?: string } } | { ok: false, error: object }}
 */
export function toolsListPage({
  cursor = undefined,
  policy = DEFAULT_DEPLOYMENT_POLICY,
  now = Date.now(),
  cursorStore = null,
} = {}) {
  const resolvedPolicy = normalizeDeploymentPolicy(policy);
  const pages = catalogPages(resolvedPolicy);
  const clock = Number.isFinite(now) ? now : Date.now();
  let pageIndex = 0;
  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor, resolvedPolicy, clock, cursorStore);
    if (!decoded.ok) return decoded;
    pageIndex = decoded.pageIndex;
    if (!Number.isSafeInteger(pageIndex) || pageIndex < 1 || pageIndex >= pages.length) {
      return cursorError('cursor-position', 'invalid cursor: page position out of range');
    }
  }
  const page = pages[pageIndex];
  const result = { tools: page.tools };
  if (pageIndex + 1 < pages.length) {
    result.nextCursor = issueCursor(resolvedPolicy, pageIndex + 1, clock, cursorStore);
  }
  return Object.freeze({ ok: true, result: Object.freeze(result) });
}

/** Measure every page: tools array bytes, full result bytes (including nextCursor), and standard id=1 response bytes. */
export function measureCatalogPages({
  policy = { ...DEFAULT_DEPLOYMENT_POLICY, benchList: true, benchResolve: true, benchBind: true, power: true, logic: true },
  now = 1_760_000_000_000,
} = {}) {
  const resolvedPolicy = normalizeDeploymentPolicy(policy);
  const pages = catalogPages(resolvedPolicy);
  const localStore = createCatalogCursorStore();
  const rows = [];
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const toolsBytes = Buffer.byteLength(JSON.stringify(page.tools), 'utf8');
    const result = { tools: page.tools };
    if (index + 1 < pages.length) result.nextCursor = issueCursor(resolvedPolicy, index + 1, now, localStore);
    const fullResultBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const standardResponseBytes = Buffer.byteLength(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result,
    }), 'utf8');
    const standardStdioLineBytes = standardResponseBytes + STDIO_LINE_DELIMITER_BYTES;
    rows.push(Object.freeze({
      moduleId: page.moduleId,
      toolCount: page.tools.length,
      toolsBytes,
      fullResultBytes,
      standardResponseBytes,
      standardStdioLineBytes,
      hasNextCursor: index + 1 < pages.length,
    }));
  }
  localStore.clear();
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
