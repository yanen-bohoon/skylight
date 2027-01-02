/**
 * Low-power analyzer service: device enumeration/resolution, physical-port lock
 * coordination, project-scoped sessions, precondition checks, host authorization
 * and persistent audit.
 *
 * The service has no built-in device profile: adapters/profiles are injected by
 * the composition root (or a profile registry), and every profile-owned value
 * comes from that adapter.
 */

import {
  POWER_CONTROL_ACTION,
  POWER_CONTROL_ACTIONS,
  POWER_ERROR_CODES,
  POWER_LIMITS,
  POWER_SESSION_ACTION,
  POWER_SESSION_ACTIONS,
  powerError,
} from './power-contract.js';
import { createPowerEventRing } from './power-event-ring.js';
import { PowerSession } from './power-session.js';
import { validatePowerProfileChannels } from './power-analyzer-stream.js';
import { physicalPortResourceKeys } from './physical-port-lock.js';
import { authorizeHostAction } from './actions.js';

const OUTPUT_COMMANDS = new Set(['start', 'set_voltage', 'stop_output']);
const POWER_IMPACTS = Object.freeze({
  open: Object.freeze(['control']),
  sessionWrite: Object.freeze(['control']),
  start: Object.freeze(['power', 'control']),
  setVoltage: Object.freeze(['power', 'control']),
  stop: Object.freeze(['power']),
});

function validAuditProject(projectKey) {
  if (typeof projectKey !== 'string' || projectKey.trim() === '') return 'global';
  const trimmed = projectKey.trim();
  if (trimmed === 'uncategorized') return 'global';
  return trimmed;
}

function auditActionFor(command) {
  return OUTPUT_COMMANDS.has(command) ? POWER_CONTROL_ACTION : POWER_SESSION_ACTION;
}

function outcomeForAudit(outcome) {
  if (outcome === 'succeeded' || outcome === 'failed' || outcome === 'blocked' || outcome === 'abandoned') {
    return outcome;
  }
  return 'failed';
}

export class PowerAnalyzerService {
  #adapter;
  #lock;
  #enumerateDevices;
  #transportFactory;
  #audit;
  #now;
  #monotonicNow;
  #commandTimeoutMs;
  #handshakeTimeoutMs;
  #maxSessions;
  #eventsCapacity;
  #controlAuthorizer;
  #sessions = new Map();
  #sequence = 0;
  #events;
  #eventsByProject = new Map();
  #closed = false;
  #defaultAuditClient;

  constructor({
    adapter = null,
    profileRegistry = null,
    physicalPortLock = null,
    enumerateDevices = null,
    transportFactory = null,
    audit = null,
    controlAuthorizer = null,
    now = Date.now,
    monotonicNow = undefined,
    commandTimeoutMs = POWER_LIMITS.commandTimeoutMs,
    handshakeTimeoutMs = POWER_LIMITS.handshakeTimeoutMs,
    maxSessions = POWER_LIMITS.maxSessions,
    eventsCapacity = POWER_LIMITS.maxEvents,
    defaultAuditClient = { kind: 'mcp', pid: process.pid, name: 'power' },
  } = {}) {
    const registered = adapter
      ?? (typeof profileRegistry?.defaultAdapter === 'function' ? profileRegistry.defaultAdapter() : null)
      ?? (typeof profileRegistry?.getDefaultAdapter === 'function' ? profileRegistry.getDefaultAdapter() : null)
      ?? null;
    this.#adapter = registered !== null && typeof registered === 'object' ? registered : null;
    this.#lock = physicalPortLock;
    this.#enumerateDevices = typeof enumerateDevices === 'function' ? enumerateDevices : async () => [];
    this.#transportFactory = typeof transportFactory === 'function' ? transportFactory : null;
    this.#audit = audit;
    this.#controlAuthorizer = controlAuthorizer;
    this.#now = now;
    this.#monotonicNow = typeof monotonicNow === 'function' ? monotonicNow : undefined;
    this.#commandTimeoutMs = commandTimeoutMs;
    this.#handshakeTimeoutMs = handshakeTimeoutMs;
    this.#maxSessions = Number.isInteger(maxSessions) && maxSessions > 0 ? maxSessions : POWER_LIMITS.maxSessions;
    this.#eventsCapacity = Number.isInteger(eventsCapacity) && eventsCapacity > 0
      ? Math.min(eventsCapacity, POWER_LIMITS.maxEvents)
      : POWER_LIMITS.maxEvents;
    this.#events = createPowerEventRing({ capacity: this.#eventsCapacity, now });
    this.#defaultAuditClient = defaultAuditClient;
  }

  get hasActiveSessions() { return this.#sessions.size > 0; }
  get adapter() { return this.#adapter; }
  get profile() { return this.#adapter?.profile ?? null; }

  #profileProblem() {
    if (this.#adapter !== null && this.profile !== null && typeof this.profile === 'object') {
      try {
        validatePowerProfileChannels(this.profile);
      } catch (error) {
        return powerError(
          POWER_ERROR_CODES.UNSUPPORTED,
          error instanceof Error ? error.message : 'power profile channel configuration is invalid',
          { reason: 'invalid-profile-channel-id' },
        );
      }
      return null;
    }
    return powerError(POWER_ERROR_CODES.UNSUPPORTED, 'no power profile adapter is configured', {
      reason: 'profile-unavailable',
    });
  }

  #newSessionId() {
    this.#sequence += 1;
    return `power-${this.#now().toString(36)}-${this.#sequence}`;
  }

  #projectRing(projectKey) {
    if (typeof projectKey !== 'string' || projectKey.trim() === '') return null;
    const key = projectKey.trim();
    let ring = this.#eventsByProject.get(key);
    if (ring === undefined) {
      ring = createPowerEventRing({ capacity: this.#eventsCapacity, now: this.#now });
      this.#eventsByProject.set(key, ring);
    }
    return ring;
  }

  #appendServiceEvent(projectKey, type, data = {}) {
    const eventData = { ...data, projectKey };
    this.#events.append(type, eventData);
    this.#projectRing(projectKey)?.append(type, eventData);
  }

  #visible(session, scope) {
    if (session === null || typeof session !== 'object') return false;
    if (scope === null || typeof scope !== 'object' || scope.level === 'global') return true;
    const projectKey = scope.projectKey;
    if (typeof projectKey !== 'string' || projectKey.trim() === '') return false;
    return session.projectKey === projectKey.trim();
  }

  #findSession(sessionId, scope) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'sessionId is required', { reason: 'missing-session-id' });
    }
    const session = this.#sessions.get(sessionId.trim());
    if (session === undefined || !this.#visible(session, scope)) {
      return powerError(POWER_ERROR_CODES.SESSION_UNKNOWN, `power session ${sessionId} does not exist`, { reason: 'session-unknown' });
    }
    return { ok: true, session };
  }

  #authorizationContext(scope, options = {}) {
    if (options?.ctx !== null && options?.ctx !== undefined && typeof options.ctx === 'object') {
      return options.ctx;
    }
    if (options?.auth !== null && options?.auth !== undefined && typeof options.auth === 'object') {
      return options.auth;
    }
    if (this.#controlAuthorizer === null || this.#controlAuthorizer === undefined) return null;
    return {
      scope,
      controlAuthorizer: this.#controlAuthorizer,
      clientRecord: options?.clientRecord ?? null,
      clientId: options?.clientId ?? null,
      liveAuthorize: typeof options?.liveAuthorize === 'function' ? options.liveAuthorize : null,
    };
  }

  #authorizationProblem(scope, { impacts, deviceId, options = {} } = {}) {
    const ctx = this.#authorizationContext(scope, options);
    if (ctx === null) return null;
    const auth = authorizeHostAction(ctx, {
      action: 'power',
      impacts: [...impacts],
      deviceId,
    });
    if (auth.ok === true) return null;
    return powerError(
      POWER_ERROR_CODES.AUTHORIZATION_DENIED,
      `power action is not authorized for this subject: ${auth.reason}`,
      {
        reason: auth.reason,
        grantResult: auth.reason,
        action: 'power',
        impacts: [...impacts],
      },
      { executed: false, outcome: 'not-executed' },
    );
  }

  async #ensureAuditWritable() {
    const audit = this.#audit;
    if (audit === null || audit === undefined) return true;
    if (typeof audit === 'function') return true;
    if (typeof audit.ensureWritable !== 'function') return true;
    try {
      const result = await audit.ensureWritable();
      return result === true;
    } catch {
      return false;
    }
  }

  async #requireAuditWritable(command) {
    const ready = await this.#ensureAuditWritable();
    if (ready) return null;
    return powerError(
      POWER_ERROR_CODES.AUDIT_UNAVAILABLE,
      'host audit storage is unavailable; power write was rejected before touching the device',
      { reason: 'audit-unavailable', command },
      { executed: false, outcome: 'not-executed' },
    );
  }

  async #devices() {
    let raw;
    try {
      raw = await this.#enumerateDevices();
    } catch (error) {
      return powerError(POWER_ERROR_CODES.DEVICE_UNKNOWN, 'device enumeration failed', {
        reason: 'enumeration-failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    const list = Array.isArray(raw) ? raw : [];
    return { ok: true, devices: list };
  }

  async listDevices({ scope = null } = {}) {
    const profileProblem = this.#profileProblem();
    if (profileProblem !== null) return profileProblem;
    const enumerated = await this.#devices();
    if (enumerated.ok !== true) return enumerated;
    const devices = enumerated.devices
      .map((raw) => this.#adapter.normalizeDevice(raw))
      .filter((device) => device !== null)
      .map((device) => ({
        deviceRef: device.deviceRef,
        path: device.path,
        vendorId: device.vendorId,
        productId: device.productId,
        stableId: device.stableId,
        pnpId: device.pnpId,
        serialNumber: device.serialNumber,
        descriptions: [...device.descriptions],
        matchedProfile: this.#adapter.matchesDevice(device),
      }));
    const sessions = [...this.#sessions.values()]
      .filter((session) => this.#visible(session, scope))
      .map((session) => session.snapshot({ leaseId: session.leaseId, revision: session.revision }));
    return {
      ok: true,
      value: {
        profile: {
          id: this.profile.id,
          displayName: this.profile.displayName,
          transport: { ...this.profile.transport },
        },
        devices,
        sessions,
      },
    };
  }

  async #recordAudit(session, entry) {
    const audit = this.#audit;
    if (audit === null || audit === undefined) return;
    if (entry.outcome === 'attempted') return;
    const action = auditActionFor(entry.command);
    const outcome = outcomeForAudit(entry.outcome);
    const details = {};
    if (typeof entry.command === 'string' && entry.command !== '') details.powerCommand = entry.command;
    const allowed = [
      'reason', 'status', 'rateHz', 'voltageV', 'voltageRaw', 'outcome', 'executed',
      'deviceRef', 'revision', 'leaseId',
    ];
    for (const key of allowed) {
      const value = key === 'deviceRef' || key === 'revision' || key === 'leaseId'
        ? (entry[key] ?? session[key])
        : (key === 'outcome' ? (entry.resultOutcome ?? entry.outcome) : entry[key]);
      if (value !== undefined && value !== null) details[key] = value;
    }
    const record = {
      client: entry.client ?? session.auditClient ?? this.#defaultAuditClient,
      sessionId: session.sessionId,
      sessionType: 'power',
      project: validAuditProject(session.projectKey),
      action,
      outcome,
      ...(typeof entry.code === 'string' && entry.code !== '' ? { code: entry.code } : {}),
      details,
    };
    if (typeof audit === 'function') {
      const result = await audit(record);
      if (result === null) throw new Error('power audit write failed');
      return;
    }
    if (typeof audit.record === 'function') {
      await audit.record(record);
      return;
    }
    if (typeof audit.recordBestEffort === 'function') {
      const result = await audit.recordBestEffort(record);
      if (result === null) throw new Error('power audit write failed');
      return;
    }
  }

  #preconditionProblem(session, params, { requirePreconditions = false } = {}) {
    const expectedDeviceRef = params?.expectedDeviceRef;
    if (expectedDeviceRef !== undefined) {
      if (typeof expectedDeviceRef !== 'string' || expectedDeviceRef.trim() === '') {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'expectedDeviceRef must be a non-empty string', {
          reason: 'invalid-expected-device-ref',
        });
      }
      if (expectedDeviceRef.trim().toUpperCase() !== session.deviceRef.toUpperCase()) {
        return powerError(POWER_ERROR_CODES.LEASE_CONFLICT, 'expectedDeviceRef does not match the session target', {
          reason: 'device-ref-mismatch',
          expectedDeviceRef: expectedDeviceRef.trim(),
        });
      }
    } else if (requirePreconditions) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'expectedDeviceRef is required for this control write', {
        reason: 'missing-expected-device-ref',
      });
    }
    const leaseId = params?.leaseId;
    if (leaseId !== undefined) {
      if (typeof leaseId !== 'string' || leaseId.trim() === '') {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'leaseId must be a non-empty string', {
          reason: 'invalid-lease-id',
        });
      }
      if (leaseId !== session.leaseId) {
        return powerError(POWER_ERROR_CODES.LEASE_CONFLICT, 'leaseId does not match the active session lease', {
          reason: 'lease-mismatch',
        });
      }
    }
    const revision = params?.revision ?? params?.expectedRevision;
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision < 0) {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'revision must be a non-negative integer', {
          reason: 'invalid-revision',
        });
      }
      if (revision !== session.revision) {
        return powerError(POWER_ERROR_CODES.LEASE_CONFLICT, 'revision is stale; re-read status before retrying', {
          reason: 'revision-mismatch',
          expectedRevision: revision,
          actualRevision: session.revision,
        });
      }
    }
    if (requirePreconditions && leaseId === undefined && revision === undefined) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'leaseId or revision is required for this control write', {
        reason: 'missing-precondition',
      });
    }
    return null;
  }

  async open(scope, params = {}, { client = null, ctx = null } = {}) {
    const profileProblem = this.#profileProblem();
    if (profileProblem !== null) return profileProblem;
    if (this.#closed) {
      return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power service is closed');
    }
    if (this.#sessions.size >= this.#maxSessions) {
      return powerError(POWER_ERROR_CODES.BUSY, 'power session limit reached', { reason: 'too-many-sessions' });
    }
    if (this.#transportFactory === null) {
      return powerError(POWER_ERROR_CODES.UNSUPPORTED, 'power transport factory is not configured', {
        reason: 'transport-unavailable',
      });
    }
    if (this.#lock === null || typeof this.#lock.acquire !== 'function') {
      return powerError(POWER_ERROR_CODES.UNSUPPORTED, 'physical port lock is not configured', {
        reason: 'lock-unavailable',
      });
    }
    for (const key of ['path', 'stableId', 'deviceRef']) {
      if (params[key] !== undefined && (typeof params[key] !== 'string' || params[key].trim() === '')) {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `${key} must be a non-empty string when supplied`, {
          reason: 'invalid-selector',
          selector: key,
        });
      }
    }
    const selector = {
      ...(typeof params.path === 'string' ? { path: params.path } : {}),
      ...(typeof params.stableId === 'string' ? { stableId: params.stableId } : {}),
      ...(typeof params.deviceRef === 'string' ? { deviceRef: params.deviceRef } : {}),
    };
    const enumerated = await this.#devices();
    if (enumerated.ok !== true) return enumerated;
    const resolved = this.#adapter.resolveDevice(enumerated.devices, selector);
    if (resolved.ok !== true) return resolved;
    const device = resolved.device;
    const denied = this.#authorizationProblem(scope, {
      impacts: POWER_IMPACTS.open,
      deviceId: device.deviceRef,
      options: { ctx, clientRecord: params.clientRecord, clientId: params.clientId },
    });
    if (denied !== null) return denied;
    const auditBlocked = await this.#requireAuditWritable('version');
    if (auditBlocked !== null) return auditBlocked;
    const sessionId = this.#newSessionId();
    const lockOwnerId = `power:${sessionId}`;
    const projectKey = scope?.level === 'project' && typeof scope.projectKey === 'string'
      ? scope.projectKey.trim()
      : null;
    const keys = physicalPortResourceKeys({
      path: device.path,
      stableId: device.stableId,
      strongStableId: device.pnpId,
      effectiveStableId: device.stableId,
      catalogIdentity: {
        path: device.path,
        stableId: device.stableId,
        pnpId: device.pnpId,
        serialNumber: device.serialNumber,
      },
    });
    const token = this.#lock.acquire(keys, { ownerId: lockOwnerId, projectKey });
    if (token === null) {
      return powerError(POWER_ERROR_CODES.LEASE_CONFLICT, 'physical port is already locked by another session', {
        reason: 'port-busy',
        path: device.path,
        deviceRef: device.deviceRef,
      });
    }
    let transport;
    try {
      transport = await this.#transportFactory({
        sessionId,
        device,
        profile: this.profile,
        options: { ...this.profile.transport },
      });
    } catch (error) {
      this.#lock.release(lockOwnerId, token);
      return powerError(POWER_ERROR_CODES.PROTOCOL_ERROR, 'failed to construct power transport', {
        reason: 'transport-factory-failed',
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    if (transport === null || typeof transport !== 'object') {
      this.#lock.release(lockOwnerId, token);
      return powerError(POWER_ERROR_CODES.PROTOCOL_ERROR, 'power transport factory returned no transport', {
        reason: 'transport-missing',
      });
    }
    const session = new PowerSession({
      sessionId,
      scope,
      projectKey,
      device,
      adapter: this.#adapter,
      transport,
      now: this.#now,
      ...(this.#monotonicNow === undefined ? {} : { monotonicNow: this.#monotonicNow }),
      commandTimeoutMs: this.#commandTimeoutMs,
      handshakeTimeoutMs: this.#handshakeTimeoutMs,
      maxEvents: this.#eventsCapacity,
      auditWrite: (entry) => this.#recordAudit(session, entry),
    });
    session.auditClient = client ?? this.#defaultAuditClient;
    session.attachLock({ ownerId: lockOwnerId, token });
    const initialized = await session.initialize({ client });
    if (initialized.ok !== true) {
      session.dispose();
      this.#lock.release(lockOwnerId, token);
      try { await transport.close?.(); } catch { /* already failed open */ }
      return initialized;
    }
    this.#sessions.set(sessionId, session);
    const leaseId = session.leaseId;
    const value = session.snapshot({ leaseId, revision: session.revision, lockOwnerId });
    this.#appendServiceEvent(projectKey, 'session.opened', {
      sessionId,
      deviceRef: device.deviceRef,
      projectKey,
      leaseId,
      revision: session.revision,
    });
    return { ok: true, value };
  }

  #releaseSession(session) {
    this.#sessions.delete(session.sessionId);
    const lockOwnerId = `power:${session.sessionId}`;
    try { this.#lock?.release(lockOwnerId, session.lockToken ?? undefined); } catch { /* release best effort */ }
  }

  async close(scope, params = {}, { client = null } = {}) {
    const found = this.#findSession(params.sessionId, scope);
    if (found.ok !== true) return found;
    const session = found.session;
    if (params.expectedDeviceRef !== undefined || params.leaseId !== undefined || params.revision !== undefined || params.expectedRevision !== undefined) {
      const mismatch = this.#preconditionProblem(session, params, { requirePreconditions: false });
      if (mismatch !== null) return mismatch;
    }
    const closed = await session.close();
    this.#releaseSession(session);
    this.#appendServiceEvent(session.projectKey, 'session.closed', {
      sessionId: session.sessionId,
      deviceRef: session.deviceRef,
    });
    return { ok: true, value: { ...closed.value, leaseReleased: true } };
  }

  async #sessionCall(scope, params, fn, {
    requirePreconditions = false,
    impacts = null,
    options = {},
    auditCommand = null,
  } = {}) {
    const found = this.#findSession(params.sessionId, scope);
    if (found.ok !== true) return found;
    const session = found.session;
    const mismatch = this.#preconditionProblem(session, params, { requirePreconditions });
    if (mismatch !== null) return mismatch;
    if (impacts !== null) {
      const denied = this.#authorizationProblem(scope, {
        impacts,
        deviceId: session.deviceRef,
        options,
      });
      if (denied !== null) return denied;
    }
    if (auditCommand !== null) {
      const blocked = await this.#requireAuditWritable(auditCommand);
      if (blocked !== null) return blocked;
    }
    return fn(session);
  }

  async sessionAction(scope, params = {}, options = {}) {
    const action = params.action;
    const client = options?.client ?? null;
    if (!POWER_SESSION_ACTIONS.includes(action)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `unknown power_session action ${String(action)}`, {
        reason: 'unknown-action',
      });
    }
    if (action === 'list') return this.listDevices({ scope });
    if (action === 'open') return this.open(scope, params, { client, ctx: options?.ctx ?? null });
    if (action === 'close') return this.close(scope, params, { client });
    if (action === 'status') {
      return this.#sessionCall(scope, params, async (session) => {
        const result = await session.queryStatus({ refresh: params.refresh === true, client });
        if (result.ok !== true) return result;
        return { ok: true, value: { ...result.value, leaseId: session.leaseId, revision: session.revision } };
      }, { options });
    }
    if (action === 'pause') {
      return this.#sessionCall(scope, params, (session) => session.pause({ client }), {
        impacts: POWER_IMPACTS.sessionWrite,
        options,
        auditCommand: 'pause',
      });
    }
    if (action === 'resume') {
      return this.#sessionCall(scope, params, (session) => session.resume({ client }), {
        impacts: POWER_IMPACTS.sessionWrite,
        options,
        auditCommand: 'resume',
      });
    }
    if (action === 'set_rate') {
      return this.#sessionCall(scope, params, (session) => session.setRate(params.rateHz, { client }), {
        impacts: POWER_IMPACTS.sessionWrite,
        options,
        auditCommand: 'set_rate',
      });
    }
    if (action === 'voltage_upload') {
      let enabled = params.enabled;
      if (enabled === undefined) {
        if (params.mode === 'enable' || params.mode === 'on') enabled = true;
        else if (params.mode === 'disable' || params.mode === 'off') enabled = false;
      }
      if (typeof enabled !== 'boolean') {
        return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'voltage_upload requires boolean enabled', {
          reason: 'invalid-enabled',
        });
      }
      return this.#sessionCall(scope, params, (session) => session.setVoltageUpload(enabled, { client }), {
        impacts: POWER_IMPACTS.sessionWrite,
        options,
        auditCommand: 'voltage_upload',
      });
    }
    return powerError(POWER_ERROR_CODES.UNSUPPORTED, `power_session action ${action} is not implemented`);
  }

  #voltageTargetProblem(params) {
    if (params?.voltage === undefined) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `${params.action} requires voltage`, {
        reason: 'missing-voltage',
      });
    }
    if (typeof this.#adapter.encodeVoltageTarget !== 'function') return null;
    const encoded = this.#adapter.encodeVoltageTarget(params.voltage);
    return encoded.ok === true ? null : encoded;
  }

  async control(scope, params = {}, options = {}) {
    const action = params.action;
    const client = options?.client ?? null;
    if (!POWER_CONTROL_ACTIONS.includes(action)) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `unknown power_control action ${String(action)}`, {
        reason: 'unknown-action',
      });
    }
    if (action === 'stop_output') {
      return this.#sessionCall(scope, params, (session) => session.stopOutput({ client }), {
        requirePreconditions: false,
        impacts: POWER_IMPACTS.stop,
        options,
        auditCommand: 'stop_output',
      });
    }
    if (action === 'start') {
      const targetProblem = this.#voltageTargetProblem(params);
      if (targetProblem !== null) return targetProblem;
      return this.#sessionCall(scope, params, (session) => session.start({ voltage: params.voltage }, { client }), {
        requirePreconditions: true,
        impacts: POWER_IMPACTS.start,
        options,
        auditCommand: 'start',
      });
    }
    if (action === 'set_voltage') {
      const targetProblem = this.#voltageTargetProblem(params);
      if (targetProblem !== null) return targetProblem;
      return this.#sessionCall(scope, params, (session) => session.setVoltage({ voltage: params.voltage }, { client }), {
        requirePreconditions: true,
        impacts: POWER_IMPACTS.setVoltage,
        options,
        auditCommand: 'set_voltage',
      });
    }
    return powerError(POWER_ERROR_CODES.UNSUPPORTED, `power_control action ${action} is not implemented`);
  }

  async read(scope, params = {}, options = {}) {
    const view = params.action ?? params.view;
    if (view !== 'raw' && view !== 'buckets') {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'power_read action must be buckets or raw', {
        reason: 'unknown-action',
      });
    }
    const found = this.#findSession(params.sessionId, scope);
    if (found.ok !== true) return found;
    const session = found.session;
    const denied = this.#authorizationProblem(scope, {
      impacts: ['read'],
      deviceId: session.deviceRef,
      options,
    });
    if (denied !== null) return denied;
    return view === 'raw' ? session.readRaw(params) : session.readBuckets(params);
  }

  async events(scope, params = {}, options = {}) {
    if (params.sessionId === undefined) {
      if (scope !== null && typeof scope === 'object' && scope.level === 'project') {
        const projectKey = typeof scope.projectKey === 'string' ? scope.projectKey.trim() : '';
        const ring = this.#projectRing(projectKey);
        if (ring === null) return this.#eventsCapacity > 0 ? createPowerEventRing({ capacity: this.#eventsCapacity, now: this.#now }).read(params) : this.#events.read(params);
        return ring.read(params);
      }
      return this.#events.read(params);
    }
    const found = this.#findSession(params.sessionId, scope);
    if (found.ok !== true) return found;
    return found.session.readEvents(params);
  }

  async dispose() {
    this.#closed = true;
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    for (const session of sessions) {
      try { await session.close(); } catch { /* best effort on shutdown */ }
      this.#releaseSession(session);
    }
  }
}

export function createPowerAnalyzerService(options = {}) {
  return new PowerAnalyzerService(options);
}
