/**
 * Generic power-analyzer session: one transport + one profile adapter + bounded
 * stream + serialized write queue + explicit state machine.
 *
 * No protocol bytes or ratios are referenced here. Everything device-specific
 * comes from the injected adapter (framing codec, command encoders, capability
 * matrix, sample classification). Timeouts/disconnects mark output state
 * `unknown` and block further writes until an explicit read-only query clears
 * the link; nothing is retried or replayed automatically.
 */

import {
  POWER_ERROR_CODES,
  POWER_LIMITS,
  powerError,
} from './power-contract.js';
import { createPowerAnalyzerStream } from './power-analyzer-stream.js';
import { createPowerEventRing } from './power-event-ring.js';

const DEFAULT_MONOTONIC = (() => {
  let counter = 0;
  return () => {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    counter += 1;
    return counter;
  };
})();

function subscribe(transport, primary, fallbackEvent, listener) {
  if (typeof transport?.[primary] === 'function') {
    const off = transport[primary](listener);
    return typeof off === 'function' ? off : () => {};
  }
  if (typeof transport?.on === 'function') {
    transport.on(fallbackEvent, listener);
    return () => {
      if (typeof transport.off === 'function') transport.off(fallbackEvent, listener);
      else if (typeof transport.removeListener === 'function') transport.removeListener(fallbackEvent, listener);
    };
  }
  if (typeof transport?.addListener === 'function') {
    transport.addListener(fallbackEvent, listener);
    return () => transport.removeListener?.(fallbackEvent, listener);
  }
  return () => {};
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map((byte) => byte & 0xFF);
  return value;
}

export class PowerSession {
  #options;
  #transport;
  #decoder;
  #stream;
  #events;
  #listeners = [];
  #writeChain = Promise.resolve();
  #waiter = null;
  #state = 'opening';
  #linkState = 'unknown';
  #outputState = 'unknown';
  #writeBlocked = false;
  #paused = false;
  #voltageUploadEnabled = false;
  #revision = 0;
  #leaseId;
  #firmware = null;
  #capabilities = null;
  #lastQueriedAt = null;
  #lastSetVoltage = null;
  #lastCommand = null;
  #auditFailure = null;
  #closed = false;
  #disposed = false;
  #lockToken = null;
  #lockOwnerId = null;

  constructor({
    sessionId,
    scope,
    projectKey,
    device,
    adapter,
    transport,
    stream = null,
    eventRing = null,
    now = Date.now,
    monotonicNow = DEFAULT_MONOTONIC,
    commandTimeoutMs = POWER_LIMITS.commandTimeoutMs,
    handshakeTimeoutMs = POWER_LIMITS.handshakeTimeoutMs,
    rawCapacity = undefined,
    maxEvents = undefined,
    rateHz = undefined,
    auditWrite = null,
    onClosed = null,
  } = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new TypeError('PowerSession needs sessionId');
    if (device === null || typeof device !== 'object') throw new TypeError('PowerSession needs device');
    if (adapter === null || typeof adapter !== 'object') throw new TypeError('PowerSession needs adapter');
    if (transport === null || typeof transport !== 'object') throw new TypeError('PowerSession needs transport');
    this.#options = {
      sessionId,
      scope,
      projectKey: projectKey ?? scope?.projectKey ?? null,
      device,
      adapter,
      now,
      monotonicNow,
      commandTimeoutMs: Number.isInteger(commandTimeoutMs) && commandTimeoutMs > 0
        ? commandTimeoutMs
        : POWER_LIMITS.commandTimeoutMs,
      handshakeTimeoutMs: Number.isInteger(handshakeTimeoutMs) && handshakeTimeoutMs > 0
        ? handshakeTimeoutMs
        : POWER_LIMITS.handshakeTimeoutMs,
      auditWrite: typeof auditWrite === 'function' ? auditWrite : null,
      onClosed: typeof onClosed === 'function' ? onClosed : null,
    };
    this.#transport = transport;
    this.#decoder = adapter.createDecoder();
    this.#stream = stream ?? createPowerAnalyzerStream({
      profile: adapter.profile,
      now: monotonicNow,
      rawCapacity,
      maxEvents,
      ...(Number.isInteger(rateHz) ? { rateHz } : {}),
      classifySample: ({ channel, raw }) => adapter.classifySample({ channel, raw }),
    });
    this.#events = eventRing ?? createPowerEventRing({ capacity: maxEvents, now });
    this.#leaseId = `power-lease-${sessionId}-${now().toString(36)}`;
  }

  get sessionId() { return this.#options.sessionId; }
  get deviceRef() { return this.#options.device.deviceRef; }
  get projectKey() { return this.#options.projectKey; }
  get scope() { return this.#options.scope; }
  get state() { return this.#state; }
  get linkState() { return this.#linkState; }
  get outputState() { return this.#outputState; }
  get revision() { return this.#revision; }
  get leaseId() { return this.#leaseId; }
  get firmware() { return this.#firmware; }
  get capabilities() { return this.#capabilities; }
  get adapter() { return this.#options.adapter; }
  get profile() { return this.#options.adapter.profile; }
  get stream() { return this.#stream; }
  get eventRing() { return this.#events; }
  get paused() { return this.#paused; }
  get rateHz() { return this.#stream.rateHz; }
  get writeBlocked() { return this.#writeBlocked; }
  get leaseProof() { return { leaseId: this.#leaseId, revision: this.#revision }; }
  get lockToken() { return this.#lockToken; }
  get lockOwnerId() { return this.#lockOwnerId; }
  get transport() { return this.#transport; }

  attachLock({ ownerId, token } = {}) {
    this.#lockOwnerId = ownerId ?? null;
    this.#lockToken = token ?? null;
  }

  #isOutputControl(command) {
    return command === 'start' || command === 'set_voltage' || command === 'stop_output';
  }

  #appendEvent(type, data = {}) {
    try {
      return this.#events.append(type, data);
    } catch {
      return null;
    }
  }

  #snapshotValue(extra = {}) {
    const profile = this.profile;
    return {
      sessionId: this.#options.sessionId,
      deviceRef: this.#options.device.deviceRef,
      profileId: profile.id,
      firmware: this.#firmware,
      capabilities: this.#capabilities,
      controlLevels: profile.controlLevels,
      safety: profile.safety,
      transport: { ...profile.transport },
      state: this.#state,
      linkState: this.#linkState,
      outputState: this.#outputState,
      writeBlocked: this.#writeBlocked,
      canWrite: this.#linkState !== 'disconnected' && this.#state === 'open' && !this.#writeBlocked,
      paused: this.#paused,
      rateHz: this.#stream.rateHz,
      voltageUploadEnabled: this.#voltageUploadEnabled,
      revision: this.#revision,
      leaseId: this.#leaseId,
      lastQueriedAt: this.#lastQueriedAt,
      lastSetVoltage: this.#lastSetVoltage,
      lastCommand: this.#lastCommand,
      stream: this.#stream.stats(),
      ...extra,
    };
  }

  snapshot(extra = {}) {
    return this.#snapshotValue(extra);
  }

  async initialize({ client = null } = {}) {
    if (this.#state !== 'opening') {
      return powerError(POWER_ERROR_CODES.BUSY, 'session was already initialized');
    }
    try {
      this.#listeners.push(subscribe(this.#transport, 'onData', 'data', (chunk) => this.#onData(chunk)));
      this.#listeners.push(subscribe(this.#transport, 'onClose', 'close', (reason) => this.#onDisconnect(reason)));
      this.#listeners.push(subscribe(this.#transport, 'onError', 'error', (error) => this.#onDisconnect(error)));
      if (typeof this.#transport.open === 'function') await this.#transport.open();
      this.#linkState = 'unknown';
      const query = await this.#queryVersion({ timeoutMs: this.#options.handshakeTimeoutMs, reason: 'handshake', client });
      if (query.ok !== true) {
        this.#state = 'error';
        await this.#safeCloseTransport();
        return query;
      }
      this.#state = 'open';
      this.#linkState = 'ready';
      this.#writeBlocked = false;
      this.#appendEvent('session.opened', {
        sessionId: this.#options.sessionId,
        deviceRef: this.deviceRef,
        firmware: this.#firmware?.raw ?? null,
        minimalReadOnly: this.#capabilities?.minimalReadOnly === true,
      });
      return { ok: true, value: this.#snapshotValue() };
    } catch (error) {
      this.#state = 'error';
      await this.#safeCloseTransport();
      return powerError(
        POWER_ERROR_CODES.PROTOCOL_ERROR,
        error instanceof Error ? error.message : String(error),
        { reason: 'open-failed' },
      );
    }
  }

  async #safeCloseTransport() {
    try {
      if (typeof this.#transport?.close === 'function') await this.#transport.close();
    } catch {
      // Close failure after a failed open must not mask the original error.
    }
  }

  #unsubscribeAll() {
    for (const off of this.#listeners) {
      try { off(); } catch { /* listener removal is best effort */ }
    }
    this.#listeners = [];
  }

  #dispatchFilterDeltas(before, after) {
    const atMs = this.#stream.elapsedOf(this.#options.monotonicNow());
    for (const reason of Object.keys(after.rejects ?? {})) {
      const delta = (after.rejects?.[reason] ?? 0) - (before.rejects?.[reason] ?? 0);
      if (delta > 0) this.#stream.noteFilter(reason, { atMs, count: delta });
    }
  }

  #onData(chunk) {
    if (this.#disposed) return;
    const before = this.#decoder.stats;
    let frames;
    try {
      frames = this.#decoder.push(chunk);
    } catch {
      this.#stream.noteFilter('dirty-packet', { atMs: this.#stream.elapsedOf(this.#options.monotonicNow()) });
      return;
    }
    const after = this.#decoder.stats;
    this.#dispatchFilterDeltas(before, after);
    for (const frame of frames) {
      if (frame.kind === 'version') {
        this.#firmware = this.#options.adapter.parseFirmware(frame.version);
        this.#capabilities = this.#options.adapter.capabilitiesFor(frame.version);
        if (this.#waiter !== null && this.#waiter.responseId === frame.id) {
          const waiter = this.#waiter;
          this.#waiter = null;
          clearTimeout(waiter.timer);
          waiter.resolve({ kind: 'version', frame });
        }
        continue;
      }
      if (frame.kind === 'ack') {
        if (this.#waiter !== null && this.#waiter.responseId === frame.id) {
          const waiter = this.#waiter;
          this.#waiter = null;
          clearTimeout(waiter.timer);
          waiter.resolve({ kind: 'ack', frame });
        }
        continue;
      }
      if (Array.isArray(frame.samples)) {
        const channel = typeof frame.channel === 'string' && frame.channel !== '' ? frame.channel : frame.kind;
        const at = this.#options.monotonicNow();
        this.#stream.ingestSamples(channel, frame.samples, at);
      }
    }
  }

  #onDisconnect(reason) {
    if (this.#closed) return;
    const was = this.#linkState;
    this.#linkState = 'disconnected';
    this.#state = 'disconnected';
    this.#outputState = 'unknown';
    this.#writeBlocked = true;
    this.#stream.markDiscontinuity('disconnect', this.#options.monotonicNow());
    this.#appendEvent('link-disconnected', {
      sessionId: this.#options.sessionId,
      reason: reason instanceof Error ? reason.message : (typeof reason === 'string' ? reason : 'transport-closed'),
      previousLinkState: was,
      outputState: 'unknown',
    });
    if (this.#waiter !== null) {
      const waiter = this.#waiter;
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve({ kind: 'disconnected' });
    }
  }

  #markUnknown(reason) {
    this.#outputState = 'unknown';
    this.#writeBlocked = true;
    this.#linkState = 'unknown';
    this.#appendEvent('state-unknown', {
      sessionId: this.#options.sessionId,
      reason,
      outputState: 'unknown',
    });
  }

  #requireUsableForWrite() {
    if (this.#state === 'closed' || this.#state === 'closing') {
      return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power session is closed');
    }
    if (this.#linkState === 'disconnected' || this.#state === 'disconnected') {
      return powerError(POWER_ERROR_CODES.DISCONNECTED, 'power transport is disconnected; output state is unknown', {
        reason: 'disconnected',
        outputState: this.#outputState,
      }, { executed: false, outcome: 'unknown' });
    }
    if (this.#writeBlocked) {
      return powerError(
        POWER_ERROR_CODES.STATE_UNKNOWN,
        'previous command timed out or link state is unknown; query status before the next write',
        { reason: 'state-unknown', outputState: this.#outputState },
      );
    }
    return null;
  }

  async #writeWire(bytes) {
    if (typeof this.#transport.write !== 'function') throw new TypeError('transport has no write()');
    await this.#transport.write(bytes);
  }

  async #audit(command, outcome, code, extra = {}, client = null) {
    const auditWrite = this.#options.auditWrite;
    if (auditWrite === null) return true;
    const { outcome: resultOutcome, ...remaining } = extra ?? {};
    try {
      await auditWrite({
        command,
        outcome,
        code: code ?? null,
        sessionId: this.#options.sessionId,
        deviceRef: this.deviceRef,
        scope: this.#options.scope,
        revision: this.#revision,
        leaseId: this.#leaseId,
        ...(client === null || client === undefined ? {} : { client }),
        ...remaining,
        ...(resultOutcome === undefined ? {} : { resultOutcome }),
      });
      return true;
    } catch (error) {
      this.#auditFailure = error;
      return false;
    }
  }

  #auditFailureResult(command, executed, outcome) {
    return powerError(
      POWER_ERROR_CODES.AUDIT_UNAVAILABLE,
      `command ${command} audit write failed; operation was not silently reported as audited`,
      { reason: 'audit-write-failed', command, executed, outcome },
      { executed, outcome },
    );
  }

  #runSerialized(task) {
    const run = this.#writeChain.then(task, task);
    this.#writeChain = run.then(() => {}, () => {});
    return run;
  }

  #takeWaiter(responseId, timeoutMs) {
    if (this.#waiter !== null) {
      return { ok: false, error: powerError(POWER_ERROR_CODES.BUSY, 'another command is still awaiting a response') };
    }
    return new Promise((resolve) => {
      const waiter = {
        responseId,
        timer: null,
        resolve: (result) => resolve(result),
      };
      // Timer handle is attached below to keep the timeout injectable via options.
      const timeoutMsSafe = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.#options.commandTimeoutMs;
      waiter.timer = setTimeout(() => {
        if (this.#waiter !== waiter) return;
        this.#waiter = null;
        waiter.resolve({ kind: 'timeout' });
      }, timeoutMsSafe);
      waiter.timer.unref?.();
      this.#waiter = waiter;
    });
  }

  async #sendAndWait(command, bytes, { timeoutMs = this.#options.commandTimeoutMs } = {}) {
    const responseId = this.#options.adapter.responseIdFor(command);
    if (responseId === null) {
      return { kind: 'protocol-error', message: `command ${command} has no response id` };
    }
    if (this.#waiter !== null) return { kind: 'busy' };
    const pending = this.#takeWaiter(responseId, timeoutMs);
    if (pending?.ok === false) return { kind: 'busy' };
    try {
      await this.#writeWire(bytes);
    } catch (error) {
      if (this.#waiter !== null) {
        const waiter = this.#waiter;
        this.#waiter = null;
        clearTimeout(waiter.timer);
      }
      return { kind: 'write-error', error };
    }
    return pending;
  }

  #handleUncertain(command, result) {
    if (result.kind === 'timeout') {
      this.#markUnknown('timeout');
      this.#lastCommand = { name: command, outcome: 'unknown', reason: 'timeout' };
      return powerError(
        POWER_ERROR_CODES.TIMEOUT,
        `command ${command} timed out; output state is unknown and no retry was attempted`,
        { reason: 'command-timeout', command, executed: true, outcome: 'unknown', outputState: this.#outputState },
        { executed: true, outcome: 'unknown' },
      );
    }
    if (result.kind === 'disconnected' || result.kind === 'write-error') {
      this.#onDisconnect(result.error ?? 'write failed');
      this.#lastCommand = { name: command, outcome: 'unknown', reason: 'disconnected' };
      return powerError(
        POWER_ERROR_CODES.DISCONNECTED,
        `command ${command} was interrupted by disconnect; output state is unknown and no retry was attempted`,
        { reason: 'disconnected', command, executed: true, outcome: 'unknown', outputState: this.#outputState },
        { executed: true, outcome: 'unknown' },
      );
    }
    if (result.kind === 'busy') {
      return powerError(POWER_ERROR_CODES.BUSY, 'another command is still awaiting a response', { command });
    }
    return powerError(POWER_ERROR_CODES.PROTOCOL_ERROR, `command ${command} did not receive a contract response`, {
      reason: result.kind,
      command,
    });
  }

  async #queryVersion({ timeoutMs = this.#options.commandTimeoutMs, reason = 'status-query', client = null } = {}) {
    return this.#runSerialized(async () => {
      if (this.#state === 'closed' || this.#state === 'disposed') {
        return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power session is closed');
      }
      if (this.#linkState === 'disconnected' || this.#state === 'disconnected') {
        return powerError(POWER_ERROR_CODES.DISCONNECTED, 'power transport is disconnected', {
          reason: 'disconnected',
        });
      }
      const built = this.#options.adapter.buildCommand('version', {}, this.#capabilities);
      if (built.ok !== true) return built;
      await this.#audit('version', 'attempted', null, { reason }, client);
      const result = await this.#sendAndWait('version', built.bytes, { timeoutMs });
      if (result.kind === 'timeout') {
        this.#markUnknown('version-timeout');
        const audited = await this.#audit('version', 'failed', POWER_ERROR_CODES.TIMEOUT, { reason, executed: true, outcome: 'unknown' }, client);
        if (!audited) return this.#auditFailureResult('version', true, 'unknown');
        return powerError(POWER_ERROR_CODES.TIMEOUT, 'version query timed out', {
          reason: 'version-timeout',
        });
      }
      if (result.kind === 'disconnected' || result.kind === 'write-error') {
        this.#onDisconnect(result.error ?? 'write failed');
        const audited = await this.#audit('version', 'failed', POWER_ERROR_CODES.DISCONNECTED, { reason, executed: true, outcome: 'unknown' }, client);
        if (!audited) return this.#auditFailureResult('version', true, 'unknown');
        return powerError(POWER_ERROR_CODES.DISCONNECTED, 'version query failed: transport disconnected', {
          reason: 'disconnected',
        });
      }
      if (result.kind !== 'version') {
        return this.#handleUncertain('version', result);
      }
      const version = result.frame.version;
      this.#firmware = this.#options.adapter.parseFirmware(version);
      this.#capabilities = this.#options.adapter.capabilitiesFor(version);
      if (this.#writeBlocked) this.#writeBlocked = false;
      this.#linkState = 'ready';
      this.#lastQueriedAt = this.#options.now();
      if (this.#state === 'opening') this.#state = 'open';
      else if (this.#state === 'disconnected') this.#state = 'open';
      this.#appendEvent('session-queried', {
        sessionId: this.#options.sessionId,
        firmware: this.#firmware?.raw ?? null,
        malformedVersion: this.#firmware?.malformed === true,
        reason,
      });
      const audited = await this.#audit('version', 'succeeded', null, { reason, executed: true, outcome: 'succeeded' }, client);
      if (!audited) return this.#auditFailureResult('version', true, 'succeeded');
      return { ok: true, value: { version, firmware: this.#firmware } };
    });
  }

  async queryStatus({ refresh = false, client = null } = {}) {
    if (this.#state === 'closed') {
      return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power session is closed');
    }
    let query = null;
    const shouldQuery = refresh === true
      || (this.#writeBlocked && this.#linkState !== 'disconnected' && this.#state !== 'disconnected');
    if (shouldQuery) {
      query = await this.#queryVersion({ reason: refresh === true ? 'refresh' : 'reconcile-unknown', client });
    }
    return {
      ok: true,
      value: this.#snapshotValue({
        queried: query !== null,
        ...(query === null ? {} : {
          query: query.ok === true
            ? { ok: true, version: query.value.version }
            : { ok: false, code: query.error?.code ?? null, message: query.error?.message ?? null },
        }),
      }),
    };
  }

  #applyCommandSuccess(command, { params = {}, encoded = null } = {}) {
    this.#lastCommand = { name: command, outcome: 'succeeded', at: this.#options.now() };
    if (command === 'start' || command === 'set_voltage') {
      this.#outputState = 'on';
      if (encoded !== null) this.#lastSetVoltage = encoded;
      this.#revision += 1;
      this.#appendEvent('control-output', {
        sessionId: this.#options.sessionId,
        command,
        outputState: this.#outputState,
        revision: this.#revision,
        ...(encoded === null ? {} : { voltageV: encoded.volts }),
      });
      return;
    }
    if (command === 'stop_output') {
      const changed = this.#outputState !== 'off';
      this.#outputState = 'off';
      if (changed) this.#revision += 1;
      this.#appendEvent('control-output', {
        sessionId: this.#options.sessionId,
        command,
        outputState: this.#outputState,
        revision: this.#revision,
        idempotent: !changed,
      });
      return;
    }
    if (command === 'pause') {
      this.#paused = true;
      this.#revision += 1;
      this.#stream.pause(this.#options.monotonicNow());
      this.#appendEvent('discontinuity', { sessionId: this.#options.sessionId, reason: 'pause' });
      return;
    }
    if (command === 'resume') {
      this.#paused = false;
      this.#revision += 1;
      this.#stream.resume(this.#options.monotonicNow());
      this.#appendEvent('discontinuity', { sessionId: this.#options.sessionId, reason: 'resume' });
      return;
    }
    if (command === 'set_rate') {
      this.#revision += 1;
      const updated = this.#stream.setRate(params.rateHz, this.#options.monotonicNow());
      if (updated.ok !== true) return updated;
      this.#appendEvent('discontinuity', {
        sessionId: this.#options.sessionId,
        reason: 'rate-change',
        rateHz: params.rateHz,
      });
      return;
    }
    if (command === 'voltage_upload_enable' || command === 'voltage_upload_disable') {
      this.#voltageUploadEnabled = command === 'voltage_upload_enable';
      this.#revision += 1;
      this.#appendEvent('telemetry-voltage-upload', {
        sessionId: this.#options.sessionId,
        enabled: this.#voltageUploadEnabled,
      });
    }
  }

  async #executeCommand(command, params = {}, { timeoutMs = this.#options.commandTimeoutMs, encoded = null, bypassWriteBlock = false, client = null } = {}) {
    return this.#runSerialized(async () => {
      if (bypassWriteBlock) {
        if (this.#state === 'closed' || this.#state === 'closing') {
          return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power session is closed');
        }
        if (this.#linkState === 'disconnected' || this.#state === 'disconnected') {
          return powerError(POWER_ERROR_CODES.DISCONNECTED, 'power transport is disconnected; fail-safe command cannot reach device', {
            reason: 'disconnected',
            outputState: this.#outputState,
          }, { executed: false, outcome: 'unknown' });
        }
        if (this.#state !== 'open' && this.#state !== 'opening') {
          return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power session is not open');
        }
      } else {
        const blocked = this.#requireUsableForWrite();
        if (blocked !== null) return blocked;
        if (this.#state !== 'open') {
          return powerError(POWER_ERROR_CODES.NOT_OPEN, 'power session is not open');
        }
      }
      const built = this.#options.adapter.buildCommand(command, params, this.#capabilities);
      if (built.ok !== true) {
        const audited = await this.#audit(command, 'blocked', built.error?.code ?? POWER_ERROR_CODES.UNSUPPORTED, {
          reason: built.error?.details?.reason ?? 'capability-denied',
          executed: false,
          outcome: 'not-executed',
        }, client);
        if (!audited) return this.#auditFailureResult(command, false, 'not-executed');
        return built;
      }
      await this.#audit(command, 'attempted', null, {
        ...(params?.rateHz === undefined ? {} : { rateHz: params.rateHz }),
        ...(params?.voltage === undefined ? {} : { voltage: params.voltage }),
      }, client);
      const result = await this.#sendAndWait(command, built.bytes, { timeoutMs });
      if (result.kind === 'timeout' || result.kind === 'disconnected' || result.kind === 'write-error'
        || result.kind === 'busy' || result.kind === 'protocol-error') {
        const failure = this.#handleUncertain(command, result);
        const audited = await this.#audit(command, 'failed', failure.error?.code ?? null, {
          reason: failure.error?.details?.reason ?? result.kind,
          executed: true,
          outcome: 'unknown',
        }, client);
        if (!audited) return this.#auditFailureResult(command, true, 'unknown');
        return failure;
      }
      if (result.kind === 'ack' && result.frame.status !== 0) {
        if (this.#isOutputControl(command)) this.#outputState = 'unknown';
        this.#lastCommand = { name: command, outcome: 'failed', status: result.frame.status };
        const audited = await this.#audit(command, 'failed', POWER_ERROR_CODES.COMMAND_FAILED, {
          status: result.frame.status,
          executed: true,
          outcome: 'failed',
        }, client);
        if (!audited) return this.#auditFailureResult(command, true, 'failed');
        return powerError(
          POWER_ERROR_CODES.COMMAND_FAILED,
          `device rejected ${command} with status 0x${Number(result.frame.status).toString(16)}`,
          { command, status: result.frame.status },
          { executed: true, outcome: 'failed' },
        );
      }
      if (result.kind !== 'ack') {
        return this.#handleUncertain(command, result);
      }
      const applied = this.#applyCommandSuccess(command, { params, encoded });
      if (applied !== undefined && applied?.ok === false) return applied;
      const audited = await this.#audit(command, 'succeeded', null, {
        ...(encoded === null ? {} : { voltageV: encoded.volts, voltageRaw: encoded.raw }),
        ...(params?.rateHz === undefined ? {} : { rateHz: params.rateHz }),
        executed: true,
        outcome: 'succeeded',
      }, client);
      if (!audited) return this.#auditFailureResult(command, true, 'succeeded');
      return { ok: true, value: this.#snapshotValue({ command: { name: command } }) };
    });
  }

  async start({ voltage }, { client = null } = {}) {
    const encoded = this.#options.adapter.encodeVoltageTarget(voltage);
    if (encoded.ok !== true) return encoded;
    return this.#executeCommand('start', { voltage }, { encoded, client });
  }

  async setVoltage({ voltage }, { client = null } = {}) {
    const encoded = this.#options.adapter.encodeVoltageTarget(voltage);
    if (encoded.ok !== true) return encoded;
    return this.#executeCommand('set_voltage', { voltage }, { encoded, client });
  }

  /** Fail-safe stop: one explicit call executes; no second approval; idempotent device command. */
  async stopOutput({ client = null } = {}) {
    // Fail-safe output-down action: one explicit call remains executable even
    // when state-unknown/writeBlocked or an update lease blocks other writes.
    return this.#executeCommand('stop_output', {}, { bypassWriteBlock: true, client });
  }

  async pause({ client = null } = {}) {
    return this.#executeCommand('pause', {}, { client });
  }

  async resume({ client = null } = {}) {
    return this.#executeCommand('resume', {}, { client });
  }

  async setRate(rateHz, { client = null } = {}) {
    const range = this.profile.safety?.rateHz;
    if (range === null || typeof range !== 'object') {
      return powerError(POWER_ERROR_CODES.UNSUPPORTED, 'profile does not declare a sample rate range', {
        reason: 'rate-unsupported',
      });
    }
    if (!Number.isInteger(rateHz) || rateHz < range.min || rateHz > range.max) {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, `rateHz must be an integer ${range.min}..${range.max}`, {
        reason: 'rate-out-of-range',
      });
    }
    return this.#executeCommand('set_rate', { rateHz }, { client });
  }

  async setVoltageUpload(enabled, { client = null } = {}) {
    if (typeof enabled !== 'boolean') {
      return powerError(POWER_ERROR_CODES.INVALID_ARGUMENT, 'voltage_upload enabled must be a boolean');
    }
    return this.#executeCommand(enabled ? 'voltage_upload_enable' : 'voltage_upload_disable', {}, { client });
  }

  async close() {
    if (this.#closed) return { ok: true, value: { sessionId: this.#options.sessionId, state: 'closed' } };
    this.#state = 'closing';
    this.#unsubscribeAll();
    try {
      this.#decoder.flush();
    } catch { /* flush accounting only */ }
    let closeError = null;
    try {
      if (typeof this.#transport.close === 'function') await this.#transport.close();
    } catch (error) {
      closeError = error;
    }
    this.#closed = true;
    this.#disposed = true;
    this.#state = 'closed';
    this.#linkState = 'closed';
    if (this.#waiter !== null) {
      const waiter = this.#waiter;
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve({ kind: 'disconnected' });
    }
    this.#appendEvent('session.closed', {
      sessionId: this.#options.sessionId,
      deviceRef: this.deviceRef,
      ...(closeError === null ? {} : { closeError: closeError instanceof Error ? closeError.message : String(closeError) }),
    });
    try { this.#options.onClosed?.(this, { closeError }); } catch { /* lifecycle callback best effort */ }
    return {
      ok: true,
      value: {
        sessionId: this.#options.sessionId,
        state: 'closed',
        leaseReleased: true,
        ...(closeError === null ? {} : { closeError: closeError instanceof Error ? closeError.message : String(closeError) }),
      },
    };
  }

  dispose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#disposed = true;
    this.#unsubscribeAll();
    this.#state = 'closed';
    this.#linkState = 'closed';
    if (this.#waiter !== null) {
      const waiter = this.#waiter;
      this.#waiter = null;
      clearTimeout(waiter.timer);
      waiter.resolve({ kind: 'disconnected' });
    }
  }

  readRaw(options = {}) {
    return this.#stream.readRaw(options);
  }

  readBuckets(options = {}) {
    return this.#stream.readBuckets(options);
  }

  readEvents(options = {}) {
    return this.#events.read(options);
  }
}

export { createPowerEventRing };
