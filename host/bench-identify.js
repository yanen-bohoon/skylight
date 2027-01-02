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

// start must synchronously transfer ownership of an isolated process tree,
// or throw before spawning. tree.exited resolves true only when ALL members
// have exited. A kill request, pipe closure or root exit is insufficient.
async function runProbe(backend, probe, guard, signal, timeoutMs, release, commit) {
  let tree;
  let stopped = false;
  let timer;
  let poll;
  const interrupted = Promise.withResolvers();
  function interrupt(reason) {
    stopped = true;
    interrupted.resolve(reason);
  }
  const cancel = () => interrupt(failure('cancelled', 'operation/cancelled'));
  const check = () => stopped ? failure('stopped') : guard();
  let exitConfirmation;
  let result;
  try {
    signal?.addEventListener('abort', cancel, { once: true });
    const denied = guard();
    if (denied) return denied;
    tree = backend.start(probe);
    if (tree == null) return failure('backend-failed');
    exitConfirmation = Promise.resolve(tree.exited).catch(() => false);
    timer = setTimeout(() => interrupt(failure('timeout')), timeoutMs);
    poll = setInterval(() => {
      try {
        const rejection = guard();
        if (rejection) interrupt(rejection);
      } catch { interrupt(failure('authorization-unavailable')); }
    }, 25);
    result = await Promise.race([interrupted.promise, readIdentity(tree, check)]);
  } catch {
    result = failure('backend-failed');
  } finally {
    stopped = true;
    clearInterval(poll);
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (tree == null) await release();
  }
  if (tree == null) return result;
  try { Promise.resolve(tree.killTree()).catch(() => {}); } catch { /* still require independent confirmation */ }
  const exited = Promise.resolve(exitConfirmation);
  // Late confirmation still releases the lease. Unknown exit retains it.
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  const confirmed = await Promise.race([exited, deadline]);
  clearTimeout(timer);
  if (confirmed !== true) {
    exited.then(ok => ok === true && release()).catch(() => {});
    return failure('tree-exit-unconfirmed');
  }
  try {
    if (result.ok) return guard() ?? await commit(result, guard);
  } finally {
    await release();
  }
  return guard() ?? result;
}

/**
 * Host-only dependencies. debugEnabled and authorize must synchronously
 * recheck live state. reserve must share the debug/flash physical lock.
 * No real backend is certified here. Only inject one after proving its exact
 * build, startup, reads and teardown leave the running target untouched.
 */
export function createBenchIdentifyAdapter({
  resolveCandidate, debugEnabled, authorize, reserve, audit, backend, publishEvidence, timeoutMs = 3000,
}) {
  return async function benchIdentify(args, ctx) {
    const project = ctx?.scope?.projectKey;
    let auditInterrupted = false;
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
    async function boundedRecord(...fields) {
      const stop = Promise.withResolvers();
      const cancel = () => {
        auditInterrupted = true;
        stop.resolve(false);
      };
      const timer = setTimeout(cancel, timeoutMs);
      const poll = ctx?.cancelRequested && setInterval(() => {
        try { if (ctx.cancelRequested()) cancel(); } catch { cancel(); }
      }, 25);
      ctx?.signal?.addEventListener('abort', cancel, { once: true });
      try {
        // Still enqueue a terminal failure behind a stalled write, without
        // waiting a second full deadline or holding the physical reservation.
        if (auditInterrupted || ctx?.signal?.aborted) cancel();
        return await Promise.race([record(...fields), stop.promise]);
      } finally {
        clearTimeout(timer);
        clearInterval(poll);
        ctx?.signal?.removeEventListener('abort', cancel);
      }
    }
    async function identify() {
      const input = snapshot(args);
      // An unscoped rejection may be logged against the requested project only.
      // Never use this fallback to authorize or resolve a candidate.
      if (auditProject === null && mcpProjectKeyProblem(input?.project) === null) auditProject = input.project;
      const invalid = benchToolArgumentFailure('bench_identify', input);
      if (invalid) return invalid;
      if (ctx?.scope?.level !== 'project' || input.project !== project) return failure('scope-mismatch', 'bench/scope-required');
      if (debugEnabled() !== true) return failure('debug-disabled', 'mcp/module-disabled');
      if (backend?.version !== VERSION || backend.zeroSideEffectVerified !== true) return failure('backend-unverified');
      const probe = selectProbe(input, await resolveCandidate(input, ctx));
      if (!probe) return failure('candidate-unverified');
      function guard() {
        if (ctx.signal?.aborted || ctx.cancelRequested?.()) return failure('cancelled', 'operation/cancelled');
        if (debugEnabled() !== true) return failure('debug-disabled', 'mcp/module-disabled');
        if (backend.version !== VERSION || backend.zeroSideEffectVerified !== true) return failure('backend-unverified');
        if (typeof ctx.liveAuthorize !== 'function' || ctx.scope.level !== 'project' || ctx.scope.projectKey !== project
            || authorize(ctx, { action: 'probe', impacts: ['read'], deviceId: probe.probeRef })?.ok !== true) {
          return failure('probe-read-denied', 'permission_denied');
        }
        return null;
      }
      const denied = guard();
      if (denied) return denied;
      const authorized = await boundedRecord('succeeded', 'probe-read-authorized');
      const revoked = guard();
      if (revoked) return revoked;
      if (!authorized) return failure('audit-unavailable');
      const lease = await reserve(probe);
      if (!lease || typeof lease.release !== 'function') return failure('probe-busy', 'device/busy');
      async function commit(result, recheck) {
        const saved = await boundedRecord('succeeded', 'identified');
        const denied = recheck();
        if (denied) return denied;
        if (!saved) return failure('audit-unavailable');
        if (!publishEvidence) return result;
        return publishEvidence({ ...result.value, probeRef: probe.probeRef }) === true
          ? result : failure('evidence-rejected');
      }
      return runProbe(backend, probe, guard, ctx.signal, timeoutMs, () => lease.release(), commit);
    }
    let result;
    try { result = await identify(); } catch { result = failure('identify-unavailable'); }
    if (result.ok) return result;
    try {
      if (await boundedRecord('failed', result.error?.details.reason, result.error?.code)) return result;
    } catch { /* No identity can be returned without an audit. */ }
    if (['bench/scope-required', 'tool/invalid-arguments', 'operation/cancelled'].includes(result.error?.code)) return result;
    return failure('audit-unavailable');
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
  controlAuthorizer, audit, backend, timeoutMs,
}) {
  async function identify({ args, projectKey, scope, liveAuthorize, client, signal }) {
    let observation;
    let selector;
    function current() {
      const records = control.snapshot()?.records;
      return control.discovery.isStale() === false && records && uniqueProbe(records, observation);
    }
    const run = createBenchIdentifyAdapter({
      debugEnabled, audit, backend, timeoutMs,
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
      authorize: (ctx, request) => current() && authorizeHostAction(ctx, request),
      reserve: probe => control.reserve(probe),
      // Synchronous compare-and-publish under the same physical reservation.
      publishEvidence: identity => publishEvidence({ ...selector, observation, ...identity }),
    });
    return run(args, { scope, liveAuthorize, client, signal, controlAuthorizer });
  }
  return Object.freeze(Object.create(control, { identify: { value: identify } }));
}
