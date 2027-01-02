import { BENCH_IDENTIFY_AUDIT_ACTION } from './bench-audit-actions.js';
import { observationEvidence } from './bench-discovery.js';
import { mcpProjectKeyProblem } from './project-scope.js';
import { benchToolArgumentFailure } from './bench-mcp-face.js';
import { BENCH_ERROR_CODES, normalizeTargetId } from './bench-contract.js';
import { cmsisDapV2ProbeRefOf, CMSIS_DAP_V2_PROBE_PROFILE, physicalIdOf, probeProfileAllowsVidPid } from './probe-registry.js';
import { STM32U5A5_CHIP_IDENTITY, STM32U5A5_DEV_ID, STM32U5A5_UID_REGISTER } from './target-profile-registry.js';

const VERSION = 'v0.12.0';
const CHIP = `read_memory ${STM32U5A5_CHIP_IDENTITY.register} 32 1`;
const UID = `read_memory ${STM32U5A5_UID_REGISTER} 32 3`;

function failure(reason, code = BENCH_ERROR_CODES.TARGET_UNVERIFIED) {
  const manual = code === BENCH_ERROR_CODES.TARGET_UNVERIFIED;
  return { ok: false, error: {
    code, message: manual ? 'Target unverified. Confirm target identity manually.' : 'Bench identification denied.',
    details: { reason, manualConfirmationRequired: manual },
  } };
}

function snapshot(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(args)) {
    const property = Object.getOwnPropertyDescriptor(args, key);
    if (typeof key !== 'string' || !property?.enumerable || !Object.hasOwn(property, 'value')) return null;
    result[key] = property.value;
  }
  return Object.freeze(result);
}

// The host resolves one current, project-scoped observation. Never select by
// client probeRef alone or use a probe serial as evidence of a target UID.
function selectProbe(args, candidate) {
  if (!candidate || candidate.project !== args.project || candidate.candidateId !== args.candidateId
      || candidate.online !== true || candidate.profileRef !== 'stm32u5a5'
      || (args.profileRef !== undefined && args.profileRef !== candidate.profileRef)) return null;
  const { vid, pid, serial } = candidate;
  if (candidate.ambiguous === true || !probeProfileAllowsVidPid(CMSIS_DAP_V2_PROBE_PROFILE, vid, pid)) return null;
  const probeRef = cmsisDapV2ProbeRefOf({ vid, pid, serial });
  const physicalId = physicalIdOf({ vid, pid, serial, profile: CMSIS_DAP_V2_PROBE_PROFILE });
  if (!physicalId || !probeRef || probeRef !== candidate.probeRef
      || (args.probeRef !== undefined && args.probeRef !== probeRef)) return null;
  return Object.freeze({ physicalId, probeRef, profileRef: candidate.profileRef, version: VERSION });
}

async function readIdentity(tree, check) {
  if (await tree.version !== VERSION) return failure('version-mismatch');
  const denied = check();
  if (denied) return denied;
  const chip = await tree.read(CHIP);
  if (typeof chip !== 'string' || !/^0x[0-9a-f]{1,8}$/iu.test(chip)
      || (Number(chip) & STM32U5A5_CHIP_IDENTITY.maskValue) !== STM32U5A5_DEV_ID) return failure('chip-mismatch');
  const revoked = check();
  if (revoked) return revoked;
  const raw = await tree.read(UID);
  if (typeof raw !== 'string' || !/^0x[0-9a-f]{1,8}( 0x[0-9a-f]{1,8}){2}$/iu.test(raw)) return failure('invalid-uid');
  const uid = raw.split(' ').map(word => word.slice(2).padStart(8, '0')).join('');
  if (/^(0{24}|f{24})$/iu.test(uid)) return failure('invalid-uid');
  const { targetId, profileRef } = normalizeTargetId(`stm32u5a5:${uid}`);
  return { ok: true, value: { targetId, profileRef, verified: true } };
}

// One absolute deadline covers lookup, admission, reads, exit and publication.
// Stop waiting for shared work without aborting its producer.
function requestBudget(ctx, now, timeoutMs) {
  const entered = now();
  const invalid = ctx?.invalidDeadline || (ctx?.deadlineAt !== undefined
    && (!Number.isSafeInteger(ctx.deadlineAt) || ctx.deadlineAt < 0));
  const deadline = Math.min(Math.min(ctx?.startedAt ?? entered, entered) + timeoutMs,
    invalid ? entered : ctx?.deadlineAt ?? Infinity);
  const stopped = Promise.withResolvers();
  let reason;
  function stop(result) {
    reason ??= result;
    stopped.resolve(null);
    return reason;
  }
  const cancel = () => stop(failure('cancelled', 'operation/cancelled'));
  const expire = () => stop(failure('timeout', 'session/aborted'));
  function check() {
    if (reason) return reason;
    try {
      if (ctx?.signal?.aborted || ctx?.cancelRequested?.()) return cancel();
    } catch { return cancel(); }
    if (invalid || !Number.isSafeInteger(deadline)) {
      return stop(failure('invalid-deadline', 'tool/invalid-arguments'));
    }
    return now() >= deadline ? expire() : null;
  }
  const timer = setTimeout(expire, Math.max(0, deadline - entered));
  const poll = setInterval(check, 25);
  ctx?.signal?.addEventListener('abort', cancel, { once: true });
  return {
    check,
    wait(work) {
      check();
      return Promise.race([work, stopped.promise]);
    },
    dispose() {
      clearTimeout(timer);
      clearInterval(poll);
      ctx?.signal?.removeEventListener('abort', cancel);
    },
  };
}

// A kill request never releases a physical reservation. Only independent
// confirmation of whole-tree exit permits release, including after return.
async function runProbe(backend, probe, guard, budget, release, commit, report) {
  let tree;
  let reading = true;
  let poll;
  let exited;
  let result;
  async function releaseTree() {
    try {
      await release();
      report('succeeded', 'tree-exit-confirmed');
    } catch { report('failed', 'release-failed'); }
  }
  try {
    const denied = guard();
    if (denied) return denied;
    tree = backend.start(probe);
    if (tree == null) return failure('backend-failed');
    exited = Promise.resolve(tree.exited).catch(() => false);
    const revoked = Promise.withResolvers();
    poll = setInterval(() => {
      try {
        const denied = guard();
        if (denied) revoked.resolve(denied);
      } catch { revoked.resolve(failure('authorization-unavailable')); }
    }, 25);
    const check = () => reading ? guard() : failure('stopped');
    result = await budget.wait(Promise.race([revoked.promise, readIdentity(tree, check)]));
  } catch {
    result = failure('backend-failed');
  } finally {
    reading = false;
    clearInterval(poll);
    if (tree == null) await budget.wait(release());
  }
  if (tree == null) return result;
  try { Promise.resolve(tree.killTree()).catch(() => {}); } catch { /* still require exit */ }
  const confirmed = await budget.wait(exited);
  if (confirmed !== true) {
    report('failed', 'tree-exit-unconfirmed');
    if (exited) void exited.then(ok => ok === true && releaseTree());
    return budget.check() ?? failure('tree-exit-unconfirmed');
  }
  try {
    const denied = guard();
    if (denied) return denied;
    return result.ok ? await commit(result, guard) : result;
  } finally {
    await budget.wait(releaseTree());
  }
}

/**
 * Host-only dependencies. debugEnabled and authorize must synchronously
 * recheck live state. reserve must share the debug/flash physical lock.
 * No real backend is certified here. Only inject one after proving its exact
 * build, startup, reads and teardown leave the running target untouched.
 */
export function createBenchIdentifyAdapter({
  resolveCandidate, debugEnabled, authorize, reserve, audit, backend, publishEvidence, timeoutMs = 3000, now = Date.now,
}) {
  return async function benchIdentify(args, ctx) {
    const project = ctx?.scope?.projectKey;
    const budget = requestBudget(ctx, now, timeoutMs);
    let auditProject = ctx?.scope?.level === 'project' && mcpProjectKeyProblem(project) === null ? project : null;
    async function record(outcome, reason, code = null) {
      if (auditProject === null) return false;
      const saved = await audit.recordBestEffort({
        client: ctx?.client ?? { kind: 'mcp', pid: process.pid },
        project: auditProject, action: BENCH_IDENTIFY_AUDIT_ACTION, sessionType: 'bench', sessionId: 'bench_identify',
        outcome, code, details: { reason },
      });
      return Boolean(saved);
    }
    function report(...fields) {
      void record(...fields).catch(() => {});
    }
    async function identify() {
      const early = budget.check();
      if (early) return early;
      const input = snapshot(args);
      // An unscoped rejection may be logged against the requested project only.
      // Never use this fallback to authorize or resolve a candidate.
      if (auditProject === null && mcpProjectKeyProblem(input?.project) === null) auditProject = input.project;
      const invalid = benchToolArgumentFailure('bench_identify', input);
      if (invalid) return invalid;
      if (ctx?.scope?.level !== 'project' || input.project !== project) return failure('scope-mismatch', 'bench/scope-required');
      if (debugEnabled() !== true) return failure('debug-disabled', 'mcp/module-disabled');
      if (backend?.version !== VERSION || backend.zeroSideEffectVerified !== true) return failure('backend-unverified');
      const candidate = await budget.wait(resolveCandidate(input, ctx));
      const interrupted = budget.check();
      if (interrupted) return interrupted;
      const probe = selectProbe(input, candidate);
      if (!probe) return failure('candidate-unverified');
      function guard() {
        const stopped = budget.check();
        if (stopped) return stopped;
        if (debugEnabled() !== true) return failure('debug-disabled', 'mcp/module-disabled');
        if (backend.version !== VERSION || backend.zeroSideEffectVerified !== true) return failure('backend-unverified');
        if (typeof ctx.liveAuthorize !== 'function' || ctx.scope.level !== 'project' || ctx.scope.projectKey !== project
            || authorize(ctx, { action: 'probe', impacts: ['read'], deviceId: probe.probeRef })?.ok !== true) {
          return failure('probe-read-denied', 'permission_denied');
        }
        return budget.check();
      }
      const denied = guard();
      if (denied) return denied;
      const authorized = await budget.wait(record('succeeded', 'probe-read-authorized'));
      const revoked = guard();
      if (revoked) return revoked;
      if (!authorized) return failure('audit-unavailable');
      const reservation = Promise.resolve(reserve(probe));
      const lease = await budget.wait(reservation);
      if (!lease && budget.check()) {
        reservation.then(late => late?.release()).catch(() => report('failed', 'release-failed'));
        return budget.check();
      }
      if (!lease || typeof lease.release !== 'function') return failure('probe-busy', 'device/busy');
      async function commit(result, recheck) {
        const saved = await budget.wait(record('succeeded', 'identified'));
        const denied = recheck();
        if (denied) return denied;
        if (!saved) return failure('audit-unavailable');
        if (!publishEvidence) return result;
        return publishEvidence({ ...result.value, probeRef: probe.probeRef }) === true
          ? result : failure('evidence-rejected');
      }
      return runProbe(backend, probe, guard, budget, () => lease.release(), commit, report);
    }
    try {
      let result;
      try { result = await identify(); } catch { result = failure('identify-unavailable'); }
      // Publication is a synchronous commit. A later cancellation cannot undo it.
      if (result.ok) {
        report('succeeded', 'identity-returned');
        return result;
      }
      result = budget.check() ?? result;
      const pending = record('failed', result.error.details.reason, result.error.code);
      if (budget.check()) {
        void pending.catch(() => {});
        return result;
      }
      const saved = await budget.wait(pending).catch(() => false);
      const interrupted = budget.check();
      if (interrupted) {
        report('failed', interrupted.error.details.reason, interrupted.error.code);
        return interrupted;
      }
      if (saved || ['bench/scope-required', 'tool/invalid-arguments'].includes(result.error.code)) return result;
      return failure('audit-unavailable');
    } finally {
      budget.dispose();
    }
  };
}

function uniqueProbe(records, observation) {
  const ref = observation.clues.probeRef;
  return records.includes(observation) && !records.some(other => {
    if (other === observation || other.role !== 'probe') return false;
    const evidence = observationEvidence(other);
    const [vid, pid] = (evidence?.vidPid ?? '').split(':');
    return other.stableDeviceId === observation.stableDeviceId || other.clues.probeRef === ref
      || cmsisDapV2ProbeRefOf({ vid, pid, serial: evidence?.canonical }) === ref;
  });
}

// Evidence belongs to one immutable observation. A bind that starts from
// that snapshot must still match the same probe on both fresh scans.
export function createBenchIdentifyEvidence(discovery) {
  const targets = new WeakMap();
  function publishEvidence({ observation, projectKey, targetId }) {
    if (discovery.isStale() || !uniqueProbe(discovery.snapshot().records, observation)) return false;
    targets.set(observation, { projectKey, targetId });
    return true;
  }
  function capture(projectKey) {
    if (discovery.isStale()) return null;
    const source = discovery.snapshot();
    return (record, records) => {
      const previous = source.records.find(row => row.stableDeviceId === record.stableDeviceId);
      const identity = targets.get(previous);
      if (identity?.projectKey !== projectKey || record.role !== 'probe' || !uniqueProbe(records, record)
          || record.clues.probeRef !== previous.clues.probeRef || record.clues.pnpId !== previous.clues.pnpId
          || record.clues.containerId !== previous.clues.containerId
          || JSON.stringify(observationEvidence(record)) !== JSON.stringify(observationEvidence(previous))) return null;
      return identity.targetId;
    };
  }
  return { publishEvidence, capture };
}

// Only the inventory can reproduce its project-specific candidate IDs. Join
// its authorized view to Host evidence from the very same generation.
export function createBenchIdentifyService({
  control, publishEvidence, debugEnabled, authorizeHostAction,
  controlAuthorizer, audit, backend, timeoutMs, now = Date.now,
}) {
  async function identify({ args, projectKey, scope, liveAuthorize, client, signal, deadlineAt, invalidDeadline, startedAt }) {
    let observation;
    let generation;
    let selector;
    function current() {
      const snapshot = control.snapshot();
      return snapshot?.generation === generation && control.discovery.isStale() === false
        && uniqueProbe(snapshot.records, observation);
    }
    const run = createBenchIdentifyAdapter({
      debugEnabled, audit, backend, timeoutMs, now,
      async resolveCandidate({ project, candidateId }) {
        if (projectKey !== project || typeof publishEvidence !== 'function') return null;
        selector = Object.freeze({ projectKey, candidateId });
        const listed = await control.list({ projectKey, scope, client, signal });
        const snapshot = control.snapshot();
        if (!listed.ok || listed.value.projectKey !== projectKey || listed.value.observation.stale
            || listed.value.observation.generation !== snapshot?.generation) return null;
        const matches = listed.value.candidates.filter(row => row.candidateId === candidateId);
        const [row] = matches;
        if (matches.length !== 1 || row.role !== 'probe' || !row.available || !row.identityVerified) return null;
        generation = snapshot.generation;
        observation = snapshot.records.find(record => record.stableDeviceId === row.stableDeviceId);
        const evidence = observationEvidence(observation);
        if (!(evidence?.kind === 'usb-serial' || (evidence?.kind === 'pnp-serial'
            && evidence.identitySource === 'pnp-serial-verified')) || observation.role !== 'probe' || !current()
            || observation.occupied || observation.debug.active || observation.debug.debugSessionConflict) return null;
        const [vid, pid] = (evidence.vidPid ?? '').split(':');
        const { probeRef, profileRef = backend.profileRef } = observation.clues;
        return { project, candidateId, vid, pid, serial: evidence.canonical, probeRef, profileRef,
          online: observation.online, ambiguous: observation.ambiguous };
      },
      authorize(ctx, request) {
        const decision = current() && authorizeHostAction(ctx, request);
        return current() && decision;
      },
      reserve: probe => control.reserve(probe),
      // Synchronous compare-and-publish under the same physical reservation.
      publishEvidence: identity => current() && publishEvidence({ ...selector, observation, ...identity }),
    });
    return run(args, { scope, liveAuthorize, client, signal, controlAuthorizer, deadlineAt, invalidDeadline, startedAt });
  }
  return Object.freeze(Object.create(control, { identify: { value: identify } }));
}
