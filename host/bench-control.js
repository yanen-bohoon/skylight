import { ACTION_NAMES } from './protocol.js';
import { physicalPortResourceKeys } from './physical-port-lock.js';
import { deriveBenchId, normalizeTargetId, parseStableDeviceId, validateBenchRecord } from './bench-contract.js';
import { equivalenceKeys, ownershipConflictVerdict } from './bench-identity.js';
import { observationEvidence } from './bench-discovery.js';
import { benchAuditAction } from './bench-audit-actions.js';
import { failure } from './operation-result.js';
import { beginHostHardwareOperation, endHostHardwareOperation, readUpdateActivityLease } from './update-activity-lease.js';

const reject = (code, reason = code.split('/').at(-1)) =>
  failure(code, 'Bench change rejected', { details: { reason } });
const busy = () => reject('bench/device-in-use');
const unverified = () => reject('bench/target-unverified');

// Close over aliases transitively: an interface can bridge a container and a
// serial number. Never take physical aliases or evidence from the MCP caller.
function observe(records, projectKey, previous, candidate, identifiedTarget) {
  const ids = new Set([...(previous?.bindings ?? []), ...(candidate?.bindings ?? [])].map(b => b.stableDeviceId));
  const remaining = new Map();
  const group = [];
  const portKeys = new Set();
  for (const binding of previous?.bindings ?? []) {
    if (binding.probeRef) portKeys.add('probeRef:' + binding.probeRef);
    const parsed = parseStableDeviceId(binding.stableDeviceId);
    for (const key of physicalPortResourceKeys({ stableId: parsed.canonical })) portKeys.add(key);
  }
  for (const record of records) {
    const hostEvidence = observationEvidence(record);
    if (!hostEvidence) continue;
    const keys = equivalenceKeys([{ hostEvidence }]);
    if (!keys.ok) return unverified();
    remaining.set(record, keys);
  }
  let changed;
  do {
    changed = false;
    for (const [record, keys] of remaining) {
      if (!ids.has(record.stableDeviceId) && !group.some(existing => {
        const verdict = ownershipConflictVerdict({
          existing, candidate: keys, existingProjectKey: projectKey, candidateProjectKey: projectKey,
        });
        return !verdict.ok || verdict.overlap;
      })) continue;
      if (record.occupied || record.debug.active) return busy();
      if (record.ambiguous) return reject('bench/device-ambiguous');
      ids.add(record.stableDeviceId);
      const { clues } = record;
      const identity = observationEvidence(record);
      if (clues.probeRef) portKeys.add('probeRef:' + clues.probeRef);
      for (const key of physicalPortResourceKeys({
        path: clues.comPort ?? clues.path, stableId: identity.canonical,
        catalogIdentity: { path: clues.interfacePath, pnpId: clues.pnpId, stableId: clues.stableId },
      })) portKeys.add(key);
      group.push(keys);
      remaining.delete(record);
      changed = true;
    }
  } while (changed);

  const hostEvidence = [];
  let verified = false;
  for (const binding of candidate?.bindings ?? []) {
    const matches = records.filter(r => r.stableDeviceId === binding.stableDeviceId);
    if (matches.length > 1) return reject('bench/device-ambiguous');
    const found = matches[0];
    if (!found?.online || !observationEvidence(found)) return unverified();
    const identified = identifiedTarget?.(found, records);
    if (identified) {
      if (identified !== candidate.targetId) return unverified();
      verified = true;
    }
    if (found.debug.targetVerified) {
      if (normalizeTargetId(found.debug.targetRef).targetId !== candidate.targetId) return unverified();
      verified = true;
    }
    if ((binding.deviceRef && binding.deviceRef !== candidate.targetId)
      || (binding.probeRef && binding.probeRef !== found.clues.probeRef)) return reject('bench/identity-mismatch');
    hostEvidence.push(observationEvidence(found));
  }
  if (candidate) {
    if (!verified) return unverified();
    const validation = validateBenchRecord(candidate, hostEvidence);
    if (!validation.ok) return reject(validation.code);
  }
  // Only a unique Host observation can narrow a legacy port reservation.
  function conflicts(kind, path) {
    if (kind !== 'serial' || !path) return true;
    const hits = records.filter(r => r.online && r.role === 'serial' && r.clues.comPort === path);
    return hits.length !== 1 || !hits[0].identityVerified || hits[0].ambiguous || ids.has(hits[0].stableDeviceId);
  }
  return { ok: true, hostEvidence, conflicts, portKeys, ids: [...ids], signature: JSON.stringify([
    [...portKeys].sort(),
    [...ids].sort(), group.map(g => g.keys).sort(), hostEvidence,
  ]) };
}

export function createBenchControl({ inventory, registry, controlAuthorizer, authorizeHostAction, audit, updateActivity, occupied, physicalPortLock, allowWrites, shellGrant, shellCommits, captureIdentity }) {
  // Legacy calls may have only a transient locator, with no provable physical
  // identity. Keep them concurrent with each other, exclude changes while in use.
  const controls = new Set();
  const all = () => true;
  let changing = null;

  function reserveControl(action, params) {
    const path = action === ACTION_NAMES.SERIAL[0] && !params?.stableId ? params?.path : null;
    if (changing?.('serial', path)) return null;
    const lease = { path };
    controls.add(lease);
    return () => controls.delete(lease);
  }

  function inUse(conflicts) {
    return physicalPortLock.hasQuarantinedOwners || [...controls].some(({ path }) => conflicts('serial', path)) || occupied(conflicts);
  }

  // Keep the optional identify lease until confirmed process tree exit.
  function reserve(probe) {
    if (!probe?.physicalId || !probe.probeRef || changing || inUse(all)) return null;
    // #137 carries usb:VID:PID:SERIAL. Debug, power and serial acquire the
    // shared identity key for that serial before opening a transport.
    const serial = /^usb:[0-9a-f]{4}:[0-9a-f]{4}:(.+)$/iu.exec(probe.physicalId)?.[1];
    if (!serial) return null;
    const ownerId = 'bench.identify:' + probe.physicalId;
    const keys = physicalPortResourceKeys({ stableId: serial, strongStableId: probe.physicalId });
    keys.push('probeRef:' + probe.probeRef);
    const records = inventory.snapshot()?.records ?? [];
    const bindings = records.filter(r => observationEvidence(r)?.canonical === serial || r.clues.probeRef === probe.probeRef);
    if (bindings.length) {
      const observed = observe(records, 'identify', { bindings }, null);
      if (!observed.ok) return null;
      keys.push(...observed.portKeys);
    }
    const token = physicalPortLock.acquire(keys, { ownerId });
    if (!token) return null;
    let gate;
    try {
      gate = updateActivity && beginHostHardwareOperation(updateActivity, 'bench.identify');
      if (gate && !gate.allowed) return null;
    } finally {
      if (updateActivity && !gate?.allowed) physicalPortLock.release(ownerId, token);
    }
    let released = false;
    return { release() {
      if (released) return;
      released = true;
      physicalPortLock.release(ownerId, token);
      if (gate) endHostHardwareOperation(updateActivity, gate.token);
    } };
  }

  // Resolve only from Host state at ingress, never from RPC arguments. When
  // configured, a missing frame cannot fall back to the ordinary write path.
  function capture(request, action) {
    const { gate, connection, context } = shellGrant(request);
    const session = gate.authenticatedShell(connection);
    if (!session || !Object.isFrozen(context) || context.action !== action
      || context.generation !== session.generation || context.signal !== session.signal
      || context.projectKey !== session.projectKey || session.signal.aborted
      || context.projectKey !== request.projectKey || context.signal !== request.signal
      || context.operation !== undefined || gate.hasWriteAccess(session, context) !== true) return null;
    return start => gate.commit(connection, context, start);
  }

  async function change({ projectKey, args, scope, liveAuthorize, signal }, action, reservation, commit) {
    const binding = action === 'bench.bind';
    const target = binding ? normalizeTargetId(args.targetId) : null;
    if (binding && !target.ok) return unverified();
    const derived = binding ? deriveBenchId({
      projectKey, targetId: target.targetId, profileRef: args.profileRef,
      roles: args.bindings.map(b => b.role), verified: true,
    }) : null;
    if (binding && !derived.ok) return reject(derived.code);
    const benchId = args.benchId ?? derived.benchId;
    if (binding && benchId !== derived.benchId) return reject('bench/identity-mismatch');
    const context = { scope, liveAuthorize, controlAuthorizer };
    const authorize = deviceId => authorizeHostAction(context, { deviceId, action, impacts: ['write'] });
    // Unbind has no target selector until the authorized lookup succeeds.
    const admission = authorize(target?.targetId ?? benchId);
    if (!admission.ok) return reject('host/unauthorized', admission.reason);
    const read = await registry.get(projectKey, benchId);
    const current = authorize(read.bench?.targetId ?? target?.targetId ?? benchId);
    if (!current.ok) return reject('host/unauthorized', current.reason);
    if (!read.ok) return reject(read.code);
    const previous = read.bench;
    if (args.benchId && !previous) return reject('bench/not-found');
    if ((!args.benchId && previous) || args.expectedRevision !== (previous?.bindingRevision ?? 0)) {
      return reject('bench/revision-conflict');
    }
    const candidate = binding ? {
      projectKey, benchId, targetId: target.targetId, alias: args.alias, profileRef: args.profileRef,
      bindings: args.bindings, bindingRevision: previous ? previous.bindingRevision + 1 : 0,
    } : null;
    function check(conflicts) {
      if (signal?.aborted) return reject('session/aborted');
      const auth = authorize((candidate ?? previous).targetId);
      if (auth?.ok !== true) return reject('host/unauthorized', auth?.reason);
      if (conflicts && inUse(conflicts)) return busy();
      if (updateActivity && readUpdateActivityLease(updateActivity).active) return reject('device/busy', 'update-in-progress');
      return null;
    }
    if (signal?.aborted) return reject('session/aborted');
    const identifiedTarget = binding ? captureIdentity?.(projectKey) : null;
    async function scan(fresh = false) {
      const result = await inventory.refresh({ signal, fresh });
      if (!result.ok || inventory.snapshot() !== result.snapshot) return reject('bench/discovery-unavailable');
      return observe(result.snapshot.records, projectKey, previous, candidate, identifiedTarget);
    }
    const first = await scan();
    if (!first.ok) return first;
    if (inUse(first.conflicts)) return busy();
    changing = first.conflicts;
    if (first.portKeys.size) {
      reservation.token = physicalPortLock.acquire(first.portKeys, { ownerId: reservation.ownerId, projectKey });
      if (!reservation.token) return busy();
    }
    if (binding) {
      const ownership = await registry.ownershipQuery(projectKey, {
        stableDeviceIds: first.ids, targetIds: [candidate.targetId],
      });
      if (!ownership.ok) return reject(ownership.code);
      if (ownership.revision !== read.revision) return reject('bench/revision-conflict');
      if (ownership.targetIds[candidate.targetId] === 'other-project') return reject('bench/device-already-bound');
      const own = new Set(previous?.bindings.map(b => b.stableDeviceId));
      for (const id of first.ids) {
        const owner = ownership.stableDeviceIds[id];
        if (owner === 'other-project') return reject('bench/device-already-bound');
        if (owner !== 'free' && !own.has(id)) return reject('bench/binding-conflict');
      }
    }
    let veto;
    async function beforeCommit(revision) {
      if (revision !== read.revision) return false;
      const last = await scan(true);
      return () => {
        if (!last.ok) veto = last;
        else if (last.signature !== first.signature) veto = reject('bench/identity-mismatch');
        else veto = check(last.conflicts);
        return !veto;
      };
    }
    const guard = commit && (start => {
      try {
        const result = commit(start);
        if (result !== false) return result;
      } catch { /* a lost grant is a veto */ }
      veto = reject('host/unauthorized', 'shell-write-denied');
      return false;
    });
    const cas = { projectKey, expectedRevision: args.expectedRevision };
    const result = binding
      ? await registry.put({ ...cas, bench: candidate, hostEvidence: first.hostEvidence }, beforeCommit, guard)
      : await registry.removeBench({ ...cas, benchId }, beforeCommit, guard);
    if (!result.ok) return veto ?? reject(result.code);
    return { ok: true, value: { benchId, bindingRevision: (result.bench ?? result.removed).bindingRevision,
      revision: result.revision, ...(binding ? { created: result.created } : { removed: true }) } };
  }

  async function run(request, action) {
    if (action !== 'bench.bind' && action !== 'bench.unbind') return reject('host/unauthorized');
    if (changing || controls.size > 0) return busy();
    changing = all;
    const reservation = { ownerId: action };
    let gate;
    try {
      let commit;
      if (shellCommits && request.client?.kind === 'shell') {
        commit = shellCommits.get(request);
        shellCommits.delete(request);
        if (!commit) return reject('host/unauthorized', 'shell-write-denied');
      } else if (shellGrant !== undefined) {
        try { commit = capture(request, action); } catch { /* deny below */ }
        if (!commit) return reject('host/unauthorized', 'shell-write-denied');
      }
      if (updateActivity) {
        gate = beginHostHardwareOperation(updateActivity, action);
        if (!gate.allowed) return reject('device/busy', gate.reason);
      }
      if (await audit.ensureWritable() !== true) return reject('host/internal', 'audit-unavailable');
      return await change(request, action, reservation, commit);
    } catch {
      return reject('host/internal', 'bench-control-unavailable');
    } finally {
      if (reservation.token) physicalPortLock.release(reservation.ownerId, reservation.token);
      changing = null;
      if (gate?.allowed) endHostHardwareOperation(updateActivity, gate.token);
    }
  }

  async function write(request) {
    const { projectKey, client, tool } = request;
    const action = benchAuditAction(tool);
    const result = await run(request, action);
    await audit.recordBestEffort({
      client, sessionId: tool, sessionType: 'bench', project: projectKey, action,
      outcome: result.ok ? 'succeeded' : result.error.code === 'host/unauthorized' ? 'blocked' : 'failed',
      ...(result.ok ? {} : { code: result.error.code, details: { reason: result.error.details.reason } }),
    });
    return result;
  }

  return Object.freeze(Object.create(inventory, {
    ...(allowWrites ? { write: { value: write } } : {}),
    reserve: { value: reserve },
    reserveControl: { value: reserveControl },
  }));
}
