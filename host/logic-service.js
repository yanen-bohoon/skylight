/**
 * Logic analyzer service: device enumeration/resolution, composite physical-port
 * lease, project-scoped session registry, Host authorization, persistent audit
 * attribution and the shared MCP/rpc argument path.
 *
 * No production WinUSB code is imported or executed here; enumeration and
 * transport construction are injected so tests stay entirely on fake transports.
 */

import {
  LOGIC_AUDIT_DETAIL_KEYS,
  LOGIC_CAPTURE_ACTIONS,
  LOGIC_EDGES_ACTIONS,
  LOGIC_ERROR_CODES,
  LOGIC_LIMITS,
  LOGIC_READ_ACTIONS,
  LOGIC_SESSION_ACTIONS,
  LOGIC_TOOL_ACTIONS,
  logicError,
  logicOk,
} from './logic-contract.js';
import { LogicSession, releaseUnconfirmed } from './logic-session.js';
import { SKY_ADAPTER, sideEffectsForWidth } from './logic-sky-adapter.js';
import { physicalPortResourceKeys } from './physical-port-lock.js';
import { authorizeHostAction } from './actions.js';
import { logicRpcArgumentProblem, logicRpcArguments } from './logic-mcp-face.js';
import { GLOBAL_SCOPE } from './project-scope.js';

function validAuditProject(projectKey) {
  if (typeof projectKey !== 'string' || projectKey.trim() === '') return 'global';
  const trimmed = projectKey.trim();
  if (trimmed === 'uncategorized') return 'global';
  return trimmed;
}

function auditOutcomeOf(result) {
  if (result?.ok === true) return 'succeeded';
  const code = result?.error?.code;
  if (code === LOGIC_ERROR_CODES.AUTHORIZATION_DENIED
    || code === LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE
    || code === LOGIC_ERROR_CODES.LEASE_CONFLICT
    || code === LOGIC_ERROR_CODES.STATE_UNKNOWN) {
    return 'blocked';
  }
  return 'failed';
}

function auditActionFor(toolAction) {
  return toolAction;
}

function leaseKeysOf(device) {
  const keys = new Set();
  for (const value of [device.if5Path, device.if0Path, device.cdcPath, device.cdcParent, device.parentDeviceId]) {
    if (typeof value !== 'string' || value === '') continue;
    for (const key of physicalPortResourceKeys({ path: value })) keys.add(key);
  }
  for (const key of physicalPortResourceKeys({
    catalogIdentity: {
      pnpId: device.parentDeviceId,
      serialNumber: device.serialNumber,
    },
  })) keys.add(key);
  if (typeof device.serialNumber === 'string' && device.serialNumber !== '') {
    keys.add(`logic:serial:${device.serialNumber.toUpperCase()}`);
  }
  if (typeof device.containerId === 'string' && device.containerId !== '') {
    keys.add(`logic:container:${device.containerId.toUpperCase()}`);
  }
  if (typeof device.parentDeviceId === 'string' && device.parentDeviceId !== '') {
    keys.add(`logic:parent:${device.parentDeviceId.toUpperCase()}`);
  }
  if (typeof device.deviceRef === 'string' && device.deviceRef !== '') {
    keys.add(`logic:ref:${device.deviceRef.toUpperCase()}`);
  }
  return [...keys];
}

function sessionRowMatchesDevice(row, device, keys) {
  if (row === null || typeof row !== 'object') return false;
  const keySet = new Set(keys);
  const fields = [
    row.path, row.endpoint, row.stableId, row.pnpId, row.serialNumber,
    row.targetDeviceId, row.deviceId, row.interfacePath, row.if5Path, row.if0Path,
  ];
  for (const value of fields) {
    if (typeof value !== 'string' || value === '') continue;
    const upper = value.trim().toUpperCase();
    if (device.serialNumber && upper.includes(device.serialNumber.toUpperCase())) return true;
    if (device.parentDeviceId && upper === device.parentDeviceId.toUpperCase()) return true;
    if (device.deviceRef && upper === device.deviceRef.toUpperCase()) return true;
    for (const key of physicalPortResourceKeys({ path: value })) {
      if (keySet.has(key)) return true;
    }
    for (const key of physicalPortResourceKeys({ stableId: value })) {
      if (keySet.has(key)) return true;
    }
  }
  return false;
}

function extractConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return config;
  return {
    width: config.width,
    clkSrc: config.clkSrc ?? config.clk_src,
    flags: config.flags ?? 0,
    sampleCount: config.sampleCount ?? config.sample_count,
    clkParam: config.clkParam ?? config.clk_param ?? 0,
    patternMask: config.patternMask ?? config.pattern_mask ?? 0,
  };
}

const AUDIT_NUMBER_KEYS = Object.freeze([
  'firmwareStatus', 'revision', 'width', 'clkSrc', 'flags', 'sampleCount', 'clkParam', 'patternMask',
  'offset', 'len', 'limit', 'channelMask', 'generation',
  'pssi_ovr_count', 'dma_error_count', 'stream_dropped_bytes', 'dma_ht_count', 'dma_tc_count',
  'statusFlags', 'read_bytes_sent', 'stream_bytes_sent', 'stream_chunks',
  'samples_captured', 'bytes_captured', 'capture_cycles', 'clk_actual_hz',
  'seqGaps', 'badFrames', 'badHeaderCrc', 'badMagic', 'badLength', 'shortFrames',
  'truncatedBytes', 'hostRingOverwritten',
]);

const AUDIT_BOOLEAN_KEYS = Object.freeze([
  'executed', 'integrityOk', 'complete', 'truncated', 'targetReset', 'com23Disabled',
]);

const AUDIT_STRING_KEYS = Object.freeze([
  'logicCommand', 'action', 'outcome', 'reason', 'status',
  'deviceRef', 'leaseId', 'captureId', 'captureState', 'captureMode',
]);

export class LogicAnalyzerService {
  #adapter;
  #lock;
  #sessionsService;
  #enumerateDevices;
  #transportFactory;
  #audit;
  #controlAuthorizer;
  #now;
  #maxSessions;
  #sessionOptions;
  #defaultAuditClient;
  #sessions = new Map();
  #owners = new WeakMap();
  #sequence = 0;
  #closed = false;

  constructor({
    adapter = SKY_ADAPTER,
    physicalPortLock = null,
    sessions = null,
    enumerateDevices = null,
    transportFactory = null,
    audit = null,
    controlAuthorizer = null,
    now = Date.now,
    maxSessions = LOGIC_LIMITS.maxSessions,
    sessionOptions = null,
    defaultAuditClient = { kind: 'mcp', pid: process.pid, name: 'logic' },
  } = {}) {
    this.#adapter = adapter ?? SKY_ADAPTER;
    this.#lock = physicalPortLock;
    this.#sessionsService = sessions;
    this.#enumerateDevices = typeof enumerateDevices === 'function' ? enumerateDevices : async () => [];
    this.#transportFactory = typeof transportFactory === 'function' ? transportFactory : null;
    this.#audit = audit;
    this.#controlAuthorizer = controlAuthorizer;
    this.#now = now;
    this.#maxSessions = Number.isInteger(maxSessions) && maxSessions > 0 ? maxSessions : LOGIC_LIMITS.maxSessions;
    this.#sessionOptions = sessionOptions !== null && typeof sessionOptions === 'object' ? sessionOptions : {};
    this.#defaultAuditClient = defaultAuditClient;
  }

  get adapter() { return this.#adapter; }
  get profile() { return this.#adapter?.profile ?? null; }

  #newSessionId() {
    this.#sequence += 1;
    return `logic-${this.#now().toString(36)}-${this.#sequence}`;
  }

  #visible(session, scope) {
    if (session === null || typeof session !== 'object') return false;
    if (scope === null || typeof scope !== 'object' || scope.level === 'global') return true;
    const projectKey = scope.projectKey;
    if (typeof projectKey !== 'string' || projectKey.trim() === '') return false;
    return session.projectKey === projectKey.trim();
  }

  #findSession(scope, sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'sessionId is required', { reason: 'missing-session-id' },
        { executed: false, outcome: 'not-executed' });
    }
    const session = this.#sessions.get(sessionId.trim());
    if (session === undefined || !this.#visible(session, scope)) {
      return logicError(LOGIC_ERROR_CODES.SESSION_UNKNOWN, `logic session ${sessionId} does not exist`, {
        reason: 'session-unknown',
      }, { executed: false, outcome: 'not-executed' });
    }
    return { ok: true, session };
  }

  #authorizationProblem(ctx, { impacts, deviceId, session = null }) {
    if (ctx === null || typeof ctx !== 'object') {
      return logicError(LOGIC_ERROR_CODES.AUTHORIZATION_DENIED, 'logic action requires an authorized request context', {
        reason: 'authorization-context-missing',
      }, { executed: false, outcome: 'not-executed' });
    }
    if (this.#closed || ctx.signal?.aborted || (ctx.isCurrent && !ctx.isCurrent())) {
      return logicError(LOGIC_ERROR_CODES.AUTHORIZATION_DENIED, 'Shell access revoked',
        { reason: 'authorization-revoked' }, { executed: false, outcome: 'not-executed' });
    }
    if (session && !this.#visible(session, ctx.scope)) {
      return logicError(LOGIC_ERROR_CODES.AUTHORIZATION_DENIED, 'Logic session project changed',
        { reason: 'project-mismatch' }, { executed: false, outcome: 'not-executed' });
    }
    if (ctx.uiOwner && session && this.#owners.get(session) !== ctx.uiOwner) {
      return logicError(LOGIC_ERROR_CODES.AUTHORIZATION_DENIED, 'Logic session belongs to another client',
        { reason: 'session-owner-mismatch' }, { executed: false, outcome: 'not-executed' });
    }
    const auth = authorizeHostAction(ctx, {
      action: 'logic',
      impacts: [...impacts],
      deviceId,
    });
    if (auth.ok === true) return null;
    return logicError(
      LOGIC_ERROR_CODES.AUTHORIZATION_DENIED,
      `logic action is not authorized for this subject: ${auth.reason}`,
      {
        reason: auth.reason,
        grantResult: auth.reason,
        action: 'logic',
        impacts: [...impacts],
        ...(session === null ? {} : { captureState: session.captureState }),
      },
      { executed: false, outcome: 'not-executed' },
    );
  }

  #auditClientOf(client, ctx) {
    if (client !== null && typeof client === 'object') {
      const kind = ['mcp', 'cli', 'shell'].includes(client.kind) ? client.kind : 'mcp';
      const pid = Number.isInteger(client.pid) && client.pid > 0
        ? client.pid
        : (Number.isInteger(ctx?.client?.pid) && ctx.client.pid > 0 ? ctx.client.pid : process.pid);
      const name = typeof client.name === 'string' && client.name.trim() !== '' ? client.name.trim() : undefined;
      return { kind, pid, ...(name === undefined ? {} : { name }) };
    }
    const record = ctx?.clientRecord !== null && typeof ctx?.clientRecord === 'object' ? ctx.clientRecord : null;
    const kind = ctx?.identity?.kind && ['mcp', 'cli', 'shell'].includes(ctx.identity.kind)
      ? ctx.identity.kind
      : (ctx?.client?.kind && ['mcp', 'cli', 'shell'].includes(ctx.client.kind) ? ctx.client.kind : 'mcp');
    const pid = Number.isInteger(ctx?.client?.pid) && ctx.client.pid > 0
      ? ctx.client.pid
      : (Number.isInteger(record?.pid) && record.pid > 0 ? record.pid : process.pid);
    const name = typeof ctx?.client?.name === 'string' && ctx.client.name.trim() !== ''
      ? ctx.client.name.trim()
      : (typeof record?.agent === 'string' && record.agent.trim() !== '' ? record.agent.trim() : undefined);
    return { kind, pid, ...(name === undefined ? {} : { name }) };
  }

  async #ensureAuditWritable() {
    const audit = this.#audit;
    if (audit === null || audit === undefined) return true;
    if (typeof audit.ensureWritable !== 'function') return true;
    try {
      const result = await audit.ensureWritable();
      return result === true;
    } catch {
      return false;
    }
  }

  #auditUnavailable(command, { executed = false, outcome = 'not-executed', extra = {} } = {}) {
    return logicError(
      LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE,
      'host audit storage is unavailable',
      { reason: 'audit-unavailable', logicCommand: command, ...extra },
      { executed, outcome },
    );
  }

  #buildAuditDetails({ toolAction, command, params, result, session, device, extra = {} }) {
    const source = {};
    const value = result?.ok === true && result.value !== null && typeof result.value === 'object' ? result.value : {};
    const config = value.config ?? session?.lastConfig ?? session?.currentCapture?.config ?? null;
    if (config !== null && typeof config === 'object') {
      const normalized = extractConfig(config);
      for (const key of ['width', 'clkSrc', 'flags', 'sampleCount', 'clkParam', 'patternMask']) {
        if (normalized[key] !== undefined) source[key] = normalized[key];
      }
    }
    const capture = value.capture ?? (session?.currentCapture === null || session?.currentCapture === undefined ? null : session.snapshot().capture ?? null);
    const status = value.status ?? capture?.status ?? value.lastDeviceStatus ?? (session?.lastDeviceStatus ?? null);
    const integrity = value.integrity ?? capture?.integrity ?? null;
    const captureId = value.captureId ?? capture?.captureId ?? null;
    const captureState = value.captureState ?? capture?.captureState ?? session?.captureState ?? null;
    const captureMode = value.mode ?? capture?.mode ?? session?.currentCapture?.mode ?? null;
    const sideEffects = value.sideEffects ?? (session === null || session === undefined ? null : null);
    const resolvedDevice = device ?? session?.device ?? null;
    const candidates = {
      logicCommand: command,
      action: toolAction,
      outcome: result?.outcome ?? auditOutcomeOf(result),
      reason: result?.error?.details?.reason,
      status: status?.state !== undefined ? String(status.state) : undefined,
      firmwareStatus: result?.error?.details?.firmwareStatus ?? value.firmwareStatus,
      deviceRef: resolvedDevice?.deviceRef,
      leaseId: value.leaseId ?? session?.leaseId,
      revision: value.revision ?? session?.revision,
      captureId: captureId ?? undefined,
      captureState: captureState ?? undefined,
      captureMode: captureMode ?? undefined,
      ...(status ?? {}),
      ...(integrity ?? {}),
      executed: result?.executed ?? (result?.ok === true ? true : undefined),
      integrityOk: integrity?.ok,
      complete: value.complete ?? capture?.complete,
      truncated: integrity ? (integrity.truncatedBytes ?? 0) > 0 : undefined,
      ...(sideEffects ?? {}),
      ...extra,
    };
    const details = {};
    for (const key of LOGIC_AUDIT_DETAIL_KEYS) {
      const candidate = candidates[key];
      if (candidate === undefined || candidate === null) continue;
      if (AUDIT_BOOLEAN_KEYS.includes(key)) {
        if (typeof candidate === 'boolean') details[key] = candidate;
        continue;
      }
      if (AUDIT_NUMBER_KEYS.includes(key)) {
        if (typeof candidate === 'number' && Number.isFinite(candidate)) details[key] = candidate;
        continue;
      }
      if (AUDIT_STRING_KEYS.includes(key)) {
        if (typeof candidate === 'string' && candidate.trim() !== '') details[key] = candidate.trim();
        continue;
      }
    }
    if (params !== null && typeof params === 'object') {
      for (const key of ['offsetBytes', 'offsetSamples', 'offset', 'len', 'limit', 'channelMask']) {
        if (typeof params[key] === 'number' && Number.isFinite(params[key])) {
          if (key === 'offsetBytes' || key === 'offsetSamples') details.offset = params[key];
          else if (key === 'offset') details.offset = params[key];
          else details[key] = params[key];
        }
      }
    }
    return details;
  }

  async #recordAudit({ ctx, client, toolAction, command, session = null, device = null, params = {}, result, extra = {} }) {
    const audit = this.#audit;
    if (audit === null || audit === undefined) return true;
    const projectKey = session?.projectKey ?? (ctx?.scope?.level === 'project' ? ctx.scope.projectKey : null)
      ?? (typeof params?.projectKey === 'string' ? params.projectKey : null);
    const entry = {
      client: this.#auditClientOf(client, ctx),
      sessionId: session?.sessionId ?? `logic:${command}`,
      sessionType: 'logic',
      project: validAuditProject(projectKey),
      action: auditActionFor(toolAction),
      outcome: auditOutcomeOf(result),
      ...(typeof result?.error?.code === 'string' && result.error.code !== '' ? { code: result.error.code } : {}),
      details: this.#buildAuditDetails({ toolAction, command, params, result, session, device, extra }),
    };
    try {
      if (typeof audit.record === 'function') {
        await audit.record(entry);
        return true;
      }
      if (typeof audit.recordBestEffort === 'function') {
        const stored = await audit.recordBestEffort(entry);
        return stored !== null;
      }
    } catch {
      return false;
    }
    return true;
  }

  async #auditBestEffort(args) {
    try { await this.#recordAudit(args); } catch { /* best effort for rejected calls */ }
  }

  async #devices() {
    let raw;
    try {
      raw = await this.#enumerateDevices();
    } catch (error) {
      return logicError(LOGIC_ERROR_CODES.DEVICE_UNKNOWN, 'logic device enumeration failed', {
        reason: 'enumeration-failed',
        detail: error instanceof Error ? error.message : String(error),
      }, { executed: false, outcome: 'not-executed' });
    }
    const list = Array.isArray(raw) ? raw : [];
    return { ok: true, devices: list };
  }

  #sessionConflict() {
    const service = this.#sessionsService;
    if (service === null || service === undefined || typeof service.listSessions !== 'function') return null;
    let rows;
    try {
      rows = service.listSessions({ scope: GLOBAL_SCOPE });
    } catch {
      return { reason: 'session-check-failed' };
    }
    if (!Array.isArray(rows)) return null;
    return { rows };
  }

  async #preconditionProblem(session, params, { require = false } = {}) {
    if (params?.expectedDeviceRef !== undefined) {
      if (typeof params.expectedDeviceRef !== 'string' || params.expectedDeviceRef.trim() === '') {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'expectedDeviceRef must be a non-empty string', {
          reason: 'invalid-expected-device-ref',
        }, { executed: false, outcome: 'not-executed' });
      }
      if (params.expectedDeviceRef.trim().toUpperCase() !== session.deviceRef.toUpperCase()) {
        return logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'expectedDeviceRef does not match the session target', {
          reason: 'device-ref-mismatch',
        }, { executed: false, outcome: 'not-executed' });
      }
    } else if (require) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'expectedDeviceRef is required', {
        reason: 'missing-expected-device-ref',
      }, { executed: false, outcome: 'not-executed' });
    }
    if (params?.leaseId !== undefined) {
      if (typeof params.leaseId !== 'string' || params.leaseId.trim() === '') {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'leaseId must be a non-empty string', {
          reason: 'invalid-lease-id',
        }, { executed: false, outcome: 'not-executed' });
      }
      if (params.leaseId !== session.leaseId) {
        return logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'leaseId does not match the active session lease', {
          reason: 'lease-mismatch',
        }, { executed: false, outcome: 'not-executed' });
      }
    }
    const revision = params?.revision ?? params?.expectedRevision;
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision < 0) {
        return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'revision must be a non-negative integer', {
          reason: 'invalid-revision',
        }, { executed: false, outcome: 'not-executed' });
      }
      if (revision !== session.revision) {
        return logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'revision is stale; re-read status before retrying', {
          reason: 'revision-mismatch',
          expectedRevision: revision,
          actualRevision: session.revision,
        }, { executed: false, outcome: 'not-executed' });
      }
    }
    return null;
  }

  #toolOfAction(toolAction) {
    return Object.entries(LOGIC_TOOL_ACTIONS).find(([, value]) => value === toolAction)?.[0] ?? null;
  }

  async command({ ctx, action, params, client = null } = {}) {
    if (this.#closed) {
      return logicError(LOGIC_ERROR_CODES.NOT_OPEN, 'logic service is closed', { reason: 'service-closed' },
        { executed: false, outcome: 'not-executed' });
    }
    const toolAction = action ?? ctx?.action;
    const toolName = this.#toolOfAction(toolAction);
    if (toolName === null) {
      return logicError(LOGIC_ERROR_CODES.UNSUPPORTED, `unknown logic action ${String(toolAction)}`, {
        reason: 'unknown-action',
      }, { executed: false, outcome: 'not-executed' });
    }
    const source = params !== null && typeof params === 'object' && !Array.isArray(params) ? params : {};
    const problem = logicRpcArgumentProblem(toolAction, source);
    if (problem !== null) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `${toolName}: ${problem}`, {
        reason: 'invalid-arguments',
        tool: toolName,
      }, { executed: false, outcome: 'not-executed' });
    }
    const rpcArgs = logicRpcArguments(toolAction, source);
    const verb = source.action;
    const toolParams = rpcArgs.args ?? { ...source };
    const scope = ctx?.scope ?? null;
    const requestClient = this.#auditClientOf(client, ctx);
    if (toolAction === LOGIC_TOOL_ACTIONS.logic_session) {
      return this.#sessionCommand({ ctx, scope, verb, params: toolParams, client: requestClient, toolAction });
    }
    if (toolAction === LOGIC_TOOL_ACTIONS.logic_capture) {
      return this.#captureCommand({ ctx, scope, verb, params: toolParams, client: requestClient, toolAction });
    }
    if (toolAction === LOGIC_TOOL_ACTIONS.logic_read) {
      return this.#readCommand({ ctx, scope, verb, params: toolParams, client: requestClient, toolAction });
    }
    if (toolAction === LOGIC_TOOL_ACTIONS.logic_edges) {
      return this.#edgesCommand({ ctx, scope, verb, params: toolParams, client: requestClient, toolAction });
    }
    return logicError(LOGIC_ERROR_CODES.UNSUPPORTED, `unknown logic action ${String(toolAction)}`, {
      reason: 'unknown-action',
    }, { executed: false, outcome: 'not-executed' });
  }

  #deviceView(device) {
    return {
      deviceRef: device.deviceRef,
      stableId: device.stableId,
      profile: device.profile,
      serialNumber: device.serialNumber,
      vendorId: device.vendorId,
      productId: device.productId,
      interfaceNumber: device.interfaceNumber,
      interfaceClass: device.interfaceClass,
      interfaceGuid: device.interfaceGuid,
      path: device.path,
      if5Path: device.if5Path,
      if0Path: device.if0Path,
      cdcParent: device.cdcParent,
      cdcPath: device.cdcPath,
      parentDeviceId: device.parentDeviceId,
      containerId: device.containerId,
      endpoints: device.endpoints,
    };
  }

  #sessionView(session) {
    return {
      ...session.snapshot(),
      leaseId: session.leaseId,
      revision: session.revision,
      leaseReleased: session.leaseReleased,
      quarantined: session.closed && !session.leaseReleased,
    };
  }

  async #sessionCommand({ ctx, scope, verb, params, client, toolAction }) {
    if (!LOGIC_SESSION_ACTIONS.includes(verb)) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `unknown logic_session action ${String(verb)}`, {
        reason: 'unknown-action',
      }, { executed: false, outcome: 'not-executed' });
    }
    if (verb === 'list') {
      const denied = this.#authorizationProblem(ctx, { impacts: ['read'], deviceId: 'logic:module' });
      if (denied !== null) {
        await this.#auditBestEffort({ ctx, client, toolAction, command: verb, params, result: denied });
        return denied;
      }
      const auditReady = await this.#ensureAuditWritable();
      if (!auditReady) return this.#auditUnavailable(verb);
      const enumerated = await this.#devices();
      if (enumerated.ok !== true) {
        const failed = { ...enumerated, executed: false, outcome: 'not-executed' };
        if (!(await this.#recordAudit({ ctx, client, toolAction, command: verb, params, result: failed }))) {
          return this.#auditUnavailable(verb);
        }
        return failed;
      }
      const devices = [];
      let invalidCount = 0;
      for (const raw of enumerated.devices) {
        const normalized = this.#adapter.normalizeDevice(raw);
        if (normalized.ok === true) devices.push(this.#deviceView(normalized.device));
        else invalidCount += 1;
      }
      const sessions = [...this.#sessions.values()]
        .filter((session) => this.#visible(session, scope))
        .map((session) => this.#sessionView(session));
      const value = {
        profile: {
          id: this.profile?.id ?? 'SkylightProbe_U5',
          displayName: this.profile?.displayName ?? 'Skylight Probe U5 M1.1',
        },
        devices,
        invalidDeviceCount: invalidCount,
        sessions,
      };
      const result = logicOk(value);
      if (!(await this.#recordAudit({ ctx, client, toolAction, command: verb, params, result }))) {
        return this.#auditUnavailable(verb, { executed: true, outcome: 'succeeded' });
      }
      return result;
    }
    if (verb === 'open') {
      return this.#openSession({ ctx, scope, params, client, toolAction });
    }
    if (verb === 'close') {
      return this.#closeSession({ ctx, scope, params, client, toolAction });
    }
    // status
    return this.#statusSession({ ctx, scope, params, client, toolAction });
  }

  async #openSession({ ctx, scope, params, client, toolAction }) {
    if (this.#sessions.size >= this.#maxSessions) {
      return logicError(LOGIC_ERROR_CODES.BUSY, 'logic session limit reached', { reason: 'too-many-sessions' },
        { executed: false, outcome: 'not-executed' });
    }
    if (this.#transportFactory === null) {
      return logicError(LOGIC_ERROR_CODES.UNSUPPORTED, 'logic transport factory is not configured', {
        reason: 'transport-unavailable',
      }, { executed: false, outcome: 'not-executed' });
    }
    if (this.#lock === null || typeof this.#lock.acquire !== 'function') {
      return logicError(LOGIC_ERROR_CODES.UNSUPPORTED, 'physical port lock is not configured', {
        reason: 'lock-unavailable',
      }, { executed: false, outcome: 'not-executed' });
    }
    const selector = {};
    for (const key of ['deviceRef', 'stableId', 'serialNumber', 'path', 'if5Path']) {
      if (typeof params[key] === 'string' && params[key].trim() !== '') selector[key] = params[key].trim();
    }
    // Authorization and audit preflight happen before any device enumeration,
    // lock acquisition or transport open. The target is re-authorized with the
    // resolved stable deviceRef below.
    const selectorDeviceId = selector.deviceRef ?? selector.stableId ?? selector.serialNumber ?? 'logic:device';
    const coarseDenied = this.#authorizationProblem(ctx, { impacts: ['control'], deviceId: selectorDeviceId });
    if (coarseDenied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, result: coarseDenied });
      return coarseDenied;
    }
    const auditReady = await this.#ensureAuditWritable();
    if (!auditReady) return this.#auditUnavailable('open');
    const enumerated = await this.#devices();
    if (enumerated.ok !== true) {
      const failed = { ...enumerated, executed: false, outcome: 'not-executed' };
      if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'open', params, result: failed }))) {
        return this.#auditUnavailable('open');
      }
      return failed;
    }
    const resolved = this.#adapter.resolveDevice(enumerated.devices, selector);
    if (resolved.ok !== true) {
      const failed = { ...resolved, executed: false, outcome: 'not-executed' };
      if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'open', params, result: failed }))) {
        return this.#auditUnavailable('open');
      }
      return failed;
    }
    const device = resolved.device;
    const denied = this.#authorizationProblem(ctx, { impacts: ['control'], deviceId: device.deviceRef });
    if (denied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, device, result: denied });
      return denied;
    }
    const keys = leaseKeysOf(device);
    if (keys.length === 0) {
      return logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'device has no physical identity keys for leasing', {
        reason: 'lease-keys-empty',
      }, { executed: false, outcome: 'not-executed' });
    }
    const existing = this.#sessionConflict();
    if (existing !== null && existing.reason !== undefined) {
      const failed = logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'unable to verify existing sessions for this composite device', {
        reason: existing.reason,
        deviceRef: device.deviceRef,
      }, { executed: false, outcome: 'not-executed' });
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, device, result: failed });
      return failed;
    }
    if (existing !== null && existing.rows.some((row) => sessionRowMatchesDevice(row, device, keys))) {
      const failed = logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'another session already holds this composite device/CDC parent', {
        reason: 'composite-device-busy',
        deviceRef: device.deviceRef,
      }, { executed: false, outcome: 'not-executed' });
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, device, result: failed });
      return failed;
    }
    const sessionId = this.#newSessionId();
    const lockOwnerId = `logic:${sessionId}`;
    const projectKey = scope?.level === 'project' && typeof scope.projectKey === 'string'
      ? scope.projectKey.trim()
      : (typeof params.projectKey === 'string' ? params.projectKey.trim() : validAuditProject(null));
    const token = this.#lock.acquire(keys, { ownerId: lockOwnerId, projectKey });
    if (token === null) {
      const failed = logicError(LOGIC_ERROR_CODES.LEASE_CONFLICT, 'physical probe lease is already held by another session', {
        reason: 'lease-conflict',
        deviceRef: device.deviceRef,
      }, { executed: false, outcome: 'not-executed' });
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, device, result: failed });
      return failed;
    }
    let transport;
    try {
      transport = await this.#transportFactory({ sessionId, device, profile: this.profile, adapter: this.#adapter });
    } catch (error) {
      if (releaseUnconfirmed(error)) {
        if (ctx.signal) this.#unconfirmedOwners.add(ctx.signal);
      } else this.#lock.release(lockOwnerId, token);
      const failed = logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'failed to construct logic transport', {
        reason: 'transport-factory-failed',
        detail: error instanceof Error ? error.message : String(error),
      }, { executed: false, outcome: 'not-executed' });
      if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'open', params, device, result: failed }))) {
        return this.#auditUnavailable('open');
      }
      return failed;
    }
    if (transport === null || typeof transport !== 'object') {
      this.#lock.release(lockOwnerId, token);
      const failed = logicError(LOGIC_ERROR_CODES.PROTOCOL_ERROR, 'logic transport factory returned no transport', {
        reason: 'transport-missing',
      }, { executed: false, outcome: 'not-executed' });
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, device, result: failed });
      return failed;
    }
    const session = new LogicSession({
      sessionId,
      scope,
      projectKey,
      device,
      transport,
      adapter: this.#adapter,
      now: this.#now,
      ...this.#sessionOptions,
    });
    session.attachLock({ ownerId: lockOwnerId, token });
    if (ctx?.signal) this.#owners.set(session, ctx.signal);
    const authorize = () => this.#authorizationProblem(ctx, { impacts: ['control'], deviceId: device.deviceRef, session });
    const initialized = authorize() ?? await session.initialize({ client, authorize });
    if (initialized.ok !== true) {
      await this.#release(session);
      const failed = { ...initialized, error: initialized.error ?? { code: LOGIC_ERROR_CODES.PROTOCOL_ERROR, message: 'logic handshake failed' } };
      if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'open', params, device, result: failed }))) {
        return this.#auditUnavailable('open', { executed: failed.executed ?? true, outcome: failed.outcome ?? 'unknown' });
      }
      return failed;
    }
    const expired = authorize();
    if (expired) {
      await this.#release(session);
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'open', params, device, result: expired });
      return expired;
    }
    this.#sessions.set(sessionId, session);
    const value = { ...this.#sessionView(session), projectKey: session.projectKey };
    const result = logicOk(value);
    if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'open', params, device, session, result }))) {
      // Do not leave an un-audited open handle/session behind.
      await this.#release(session);
      return this.#auditUnavailable('open', { executed: true, outcome: 'unknown', extra: { sessionId, deviceRef: device.deviceRef } });
    }
    return result;
  }

  async #closeSession({ ctx, scope, params, client, toolAction }) {
    const found = this.#findSession(scope, params.sessionId);
    if (found.ok !== true) return found;
    const session = found.session;
    const mismatch = await this.#preconditionProblem(session, params, { require: false });
    if (mismatch !== null) return mismatch;
    const denied = this.#authorizationProblem(ctx, { impacts: ['control'], deviceId: session.deviceRef, session });
    if (denied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'close', params, session, result: denied });
      return denied;
    }
    const result = await this.#release(session);
    if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'close', params, session, result }))) {
      const executed = result?.executed ?? (result?.ok === true ? true : true);
      const outcome = result?.ok === true ? 'succeeded' : (result?.outcome ?? 'unknown');
      return this.#auditUnavailable('close', {
        executed,
        outcome,
        extra: {
          sessionId: session.sessionId,
          captureState: session.captureState,
          leaseReleased: session.leaseReleased === true,
        },
      });
    }
    return result;
  }

  async #statusSession({ ctx, scope, params, client, toolAction }) {
    const found = this.#findSession(scope, params.sessionId);
    if (found.ok !== true) return found;
    const session = found.session;
    const denied = this.#authorizationProblem(ctx, { impacts: ['read'], deviceId: session.deviceRef, session });
    if (denied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: 'status', params, session, result: denied });
      return denied;
    }
    const auditReady = await this.#ensureAuditWritable();
    if (!auditReady) return this.#auditUnavailable('status');
    if (ctx?.isCurrent && !ctx.isCurrent()) {
      return logicError(LOGIC_ERROR_CODES.AUTHORIZATION_DENIED, 'Shell access revoked');
    }
    const result = await session.queryStatus({ refresh: params.refresh !== false, client });
    if (!(await this.#recordAudit({ ctx, client, toolAction, command: 'status', params, session, result }))) {
      return this.#auditUnavailable('status', {
        executed: result?.executed ?? false,
        outcome: result?.outcome ?? (result?.ok === true ? 'succeeded' : 'unknown'),
      });
    }
    return result;
  }

  async #captureCommand({ ctx, scope, verb, params, client, toolAction }) {
    if (!LOGIC_CAPTURE_ACTIONS.includes(verb)) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `unknown logic_capture action ${String(verb)}`, {
        reason: 'unknown-action',
      }, { executed: false, outcome: 'not-executed' });
    }
    const found = this.#findSession(scope, params.sessionId);
    if (found.ok !== true) return found;
    const session = found.session;
    const denied = this.#authorizationProblem(ctx, { impacts: ['control'], deviceId: session.deviceRef, session });
    if (denied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: verb, params, session, result: denied });
      return denied;
    }
    // STOP is one-call fail-safe: never blocked by preconditions or audit preflight.
    if (verb !== 'stop') {
      const mismatch = await this.#preconditionProblem(session, params, { require: false });
      if (mismatch !== null) {
        await this.#auditBestEffort({ ctx, client, toolAction, command: verb, params, session, result: mismatch });
        return mismatch;
      }
      const auditReady = await this.#ensureAuditWritable();
      if (!auditReady) return this.#auditUnavailable(verb);
    }
    const authorize = () => this.#authorizationProblem(ctx, { impacts: ['control'], deviceId: session.deviceRef, session });
    const finalProblem = authorize();
    if (finalProblem) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: verb, params, session, result: finalProblem });
      return finalProblem;
    }
    let result;
    if (verb === 'config') {
      result = await session.config(params.config, { client, authorize });
    } else if (verb === 'start_burst') {
      result = await session.startBurst({ config: params.config, client, authorize });
    } else if (verb === 'start_stream') {
      result = await session.startStream({ config: params.config, client, authorize });
    } else {
      result = await session.stop({ client });
    }
    if (!(await this.#recordAudit({ ctx, client, toolAction, command: verb, params, session, result }))) {
      const executed = result?.executed ?? (result?.ok === true ? true : undefined);
      const outcome = result?.outcome ?? (result?.ok === true ? 'succeeded' : 'unknown');
      return this.#auditUnavailable(verb, {
        executed: executed ?? (verb === 'stop' ? true : false),
        outcome,
        extra: {
          captureState: session.captureState,
          dirty: session.dirty,
          ...(session.currentCapture?.captureId ? { captureId: session.currentCapture.captureId } : {}),
          ...(verb === 'stop' ? { stopOk: result?.ok === true } : {}),
        },
      });
    }
    return result;
  }

  async #readCommand({ ctx, scope, verb, params, client, toolAction }) {
    if (!LOGIC_READ_ACTIONS.includes(verb)) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `unknown logic_read action ${String(verb)}`, {
        reason: 'unknown-action',
      }, { executed: false, outcome: 'not-executed' });
    }
    const found = this.#findSession(scope, params.sessionId);
    if (found.ok !== true) return found;
    const session = found.session;
    const denied = this.#authorizationProblem(ctx, { impacts: ['read'], deviceId: session.deviceRef, session });
    if (denied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: verb, params, session, result: denied });
      return denied;
    }
    const auditReady = await this.#ensureAuditWritable();
    if (!auditReady) return this.#auditUnavailable(verb);
    const rawResult = verb === 'samples'
      ? session.readSamples({
        captureId: params.captureId,
        generation: params.generation,
        cursor: params.cursor,
        offsetBytes: params.offsetBytes,
        limit: params.limit,
      })
      : session.readEvents({
        captureId: params.captureId,
        generation: params.generation,
        afterCursor: params.afterCursor,
        cursor: params.cursor,
        limit: params.limit,
        fromMs: params.fromMs,
        toMs: params.toMs,
      });
    const result = rawResult?.ok === false && (rawResult.executed === undefined || rawResult.outcome === undefined)
      ? { ...rawResult, executed: rawResult.executed ?? false, outcome: rawResult.outcome ?? 'not-executed' }
      : rawResult;
    if (!(await this.#recordAudit({ ctx, client, toolAction, command: verb, params, session, result }))) {
      return this.#auditUnavailable(verb, {
        executed: result?.ok === true,
        outcome: result?.ok === true ? 'succeeded' : (result?.outcome ?? 'failed'),
      });
    }
    return result;
  }

  async #edgesCommand({ ctx, scope, verb, params, client, toolAction }) {
    if (!LOGIC_EDGES_ACTIONS.includes(verb)) {
      return logicError(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `unknown logic_edges action ${String(verb)}`, {
        reason: 'unknown-action',
      }, { executed: false, outcome: 'not-executed' });
    }
    const found = this.#findSession(scope, params.sessionId);
    if (found.ok !== true) return found;
    const session = found.session;
    const denied = this.#authorizationProblem(ctx, { impacts: ['read'], deviceId: session.deviceRef, session });
    if (denied !== null) {
      await this.#auditBestEffort({ ctx, client, toolAction, command: verb, params, session, result: denied });
      return denied;
    }
    const auditReady = await this.#ensureAuditWritable();
    if (!auditReady) return this.#auditUnavailable(verb);
    const analysisParams = {
      captureId: params.captureId,
      generation: params.generation,
      channels: params.channels,
      channelMask: params.channelMask,
      offsetSamples: params.offsetSamples,
      sampleCount: params.sampleCount,
      ...(verb === 'edges' ? {
        edge: params.edge,
        limit: params.limit,
        cursor: params.cursor,
      } : {}),
    };
    const rawResult = verb === 'edges' ? session.readEdges(analysisParams) : session.measure(analysisParams);
    const result = rawResult?.ok === false && (rawResult.executed === undefined || rawResult.outcome === undefined)
      ? { ...rawResult, executed: rawResult.executed ?? false, outcome: rawResult.outcome ?? 'not-executed' }
      : rawResult;
    if (!(await this.#recordAudit({ ctx, client, toolAction, command: verb, params, session, result }))) {
      return this.#auditUnavailable(verb, {
        executed: result?.ok === true,
        outcome: result?.ok === true ? 'succeeded' : (result?.outcome ?? 'failed'),
      });
    }
    return result;
  }

  /** Test/diagnostic view of active sessions. */
  sessions() {
    return [...this.#sessions.values()].map((session) => ({
      sessionId: session.sessionId,
      deviceRef: session.deviceRef,
      projectKey: session.projectKey,
      quarantined: session.closed && !session.leaseReleased,
      captureState: session.captureState,
      revision: session.revision,
      leaseId: session.leaseId,
    }));
  }

  // Keep both the physical lock and the session as a quarantine until all
  // shutdown evidence is positive. Concurrent close and STOP share one result.
  #unconfirmedOwners = new WeakSet();
  #releases = new WeakMap();
  #release(session) {
    if (!this.#releases.has(session)) {
      this.#releases.set(session, this.#finishRelease(session));
    }
    return this.#releases.get(session);
  }

  async #finishRelease(session) {
    let closed;
    try {
      closed = await session.close();
      if (closed.ok && closed.value.closed && closed.value.stopped && !closed.value.transportUnconfirmed
        && this.#lock.release('logic:' + session.sessionId, session.lockToken) === true) {
        session.markLeaseReleased();
        this.#sessions.delete(session.sessionId);
        return logicOk({ ...closed.value, leaseReleased: true });
      }
    } catch { /* keep the reservation */ }
    this.#sessions.set(session.sessionId, session);
    return closed?.ok === false ? closed : logicError(LOGIC_ERROR_CODES.STATE_UNKNOWN,
      'Logic release unconfirmed', { reason: 'release-unconfirmed', leaseReleased: false },
      { executed: true, outcome: 'unknown' });
  }

  async releaseShell(signal) {
    if (!signal?.aborted) return false;
    const owned = [...this.#sessions.values()].filter(session => this.#owners.get(session) === signal);
    const results = await Promise.all(owned.map(session => this.#release(session)));
    return !this.#unconfirmedOwners.has(signal) && results.every(result => result.ok);
  }

  async dispose() {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.all([...this.#sessions.values()].map(session => this.#release(session)));
  }
}

export function createLogicAnalyzerService(options) {
  return new LogicAnalyzerService(options);
}
