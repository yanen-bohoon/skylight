/**
 * item 346 P3: read-only bench discovery and the project-scoped `bench_list` inventory.
 *
 * Read-only enumeration contract: the injected `readDeviceDirectory` returns raw host
 * observations; this module never opens exclusive handles, never writes bytes to a
 * target, never resets/halts and never creates sessions/events/claims/bindings. COM,
 * USB interface path, PnP path and IP stay observation clues only and are never emitted.
 * Stable identities come from the P1 contract (Host-issued evidence + typed IDs).
 */

import { createHmac, randomBytes } from 'node:crypto';
import {
  BENCH_ERROR_CODES,
  BINDABLE_CHANNEL_ROLES,
  OPAQUE_REF_PATTERN,
  normalizeTargetId,
  validateBindings,
  CHANNEL_CARD_STATUSES,
  DISCOVERY_STATUSES,
  deriveRttChannel,
  deriveSshStatus,
  channelCardProblem,
  sha256Hex,
} from './bench-contract.js';
import { createHostEvidence } from './bench-host-issuer.js';
import { createStableDeviceId } from './bench-identity.js';
import {
  BENCH_LIST_AUDIT_ACTION,
  BENCH_RESOLVE_AUDIT_ACTION,
  parseBenchResolveArguments,
  BENCH_MCP_ERROR_CODES,
  BENCH_REJECTION_AUDIT_SYMBOL,
} from './bench-mcp-face.js';
import { failure } from './operation-result.js';
import { mcpProjectKeyProblem } from './project-scope.js';

export const BENCH_DISCOVERY_DEFAULT_RESCAN_MS = 60_000;
export const BENCH_DISCOVERY_DEFAULT_HOTPLUG_DEBOUNCE_MS = 250;
export const BENCH_DISCOVERY_DEFAULT_ENUMERATE_TIMEOUT_MS = 5_000;
export const BENCH_LIST_AUDIT_MERGE_MS = 30_000;
const BENCH_LIST_AUDIT_MAX_WINDOWS = 256;

const CHANNEL_KEYS = Object.freeze(['serial', 'debug', 'rtt', 'ssh', 'logic', 'power']);
const BINDABLE_CHANNELS = Object.freeze(['serial', 'debug', 'ssh', 'logic', 'power']);

const CARD_CAPABILITIES = Object.freeze({
  serial: Object.freeze(['serial', 'stream', 'control']),
  debug: Object.freeze(['debug', 'control']),
  rtt: Object.freeze(['rtt']),
  ssh: Object.freeze(['ssh', 'shell', 'control']),
  logic: Object.freeze(['logic', 'capture', 'stream', 'control']),
  power: Object.freeze(['power', 'measure', 'stream', 'control']),
});

const ONLINE_VERIFIED = Object.freeze({
  serial: Object.freeze(['serial', 'stream']),
  debug: Object.freeze(['debug']),
  logic: Object.freeze(['logic', 'stream']),
  power: Object.freeze(['power', 'measure']),
});

const ONLINE_UNVERIFIED = Object.freeze({
  serial: Object.freeze(['control']),
  debug: Object.freeze(['control']),
  logic: Object.freeze(['capture', 'control']),
  power: Object.freeze(['control', 'stream']),
});

const CHANNEL_ACTIONS = Object.freeze({
  serial: Object.freeze(['open', 'close', 'read', 'write']),
  debug: Object.freeze(['debug-open', 'debug-close']),
  logic: Object.freeze(['logic-start', 'logic-capture', 'logic-read', 'logic-stop']),
  power: Object.freeze(['power-read', 'power-start', 'power-stop']),
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeToken = (value, max = 64) => (
  typeof value === 'string' && /^[a-z0-9][a-z0-9-]*$/u.test(value) && value.length <= max ? value : null
);

function channelOf(raw) {
  const direct = typeof raw?.channel === 'string' ? raw.channel : null;
  if (CHANNEL_KEYS.includes(direct) && direct !== 'rtt') return direct;
  if (direct === 'probe') return 'debug';
  const role = typeof raw?.role === 'string' ? raw.role : null;
  if (role === 'probe') return 'debug';
  if (role === 'serial' || role === 'logic' || role === 'power' || role === 'ssh') return role;
  return null;
}

function roleOf(raw, channel) {
  if (typeof raw?.role === 'string' && ['probe', 'serial', 'power', 'logic', 'ssh', 'target'].includes(raw.role)) {
    return raw.role;
  }
  if (channel === 'debug') return 'probe';
  if (channel === 'serial' || channel === 'power' || channel === 'logic' || channel === 'ssh') return channel;
  return null;
}

function normalizeDebug(raw) {
  const src = isPlainObject(raw?.debug) ? raw.debug : {};
  const active = src.active === true || src.debugSessionActive === true;
  return Object.freeze({
    active,
    debugSessionActive: active,
    targetVerified: src.targetVerified === true,
    probeProtocolSupportsRtt: src.probeProtocolSupportsRtt === true,
    controlBlockFound: src.controlBlockFound === true,
    targetReset: src.targetReset === true,
    controlBlockConflict: src.controlBlockConflict === true,
    debugSessionConflict: src.debugSessionConflict === true,
    debugSessionRef: typeof src.debugSessionRef === 'string' && src.debugSessionRef.length <= 200
      ? src.debugSessionRef
      : null,
    targetRef: typeof src.targetRef === 'string' && src.targetRef.length <= 200 ? src.targetRef : null,
    targetType: null,
  });
}

function normalizeSsh(raw) {
  if (!isPlainObject(raw?.ssh)) return null;
  const src = raw.ssh;
  const out = {
    configured: src.configured === true,
    trustedDiscovery: src.trustedDiscovery === true,
    reachable: src.reachable === true,
    hostKeyVerified: src.hostKeyVerified === true,
    authReady: src.authReady === true,
    sessionOccupied: src.sessionOccupied === true,
  };
  for (const field of ['hostRef', 'hostKeyFingerprint', 'fingerprint', 'credentialRef']) {
    if (typeof src[field] === 'string' && src[field].length > 0 && src[field].length <= 256) out[field] = src[field];
  }
  return Object.freeze(out);
}

function safeClues(raw) {
  if (!isPlainObject(raw?.clues)) return Object.freeze({});
  const clues = {};
  for (const [key, value] of Object.entries(raw.clues)) {
    if (typeof value === 'string' && value.length <= 512) clues[key] = value;
  }
  return Object.freeze(clues);
}

/** Normalize one injected observation (pure; no I/O). Returns null for malformed/unknown. */
const evidenceByObservation = new WeakMap();
export const observationEvidence = (record) => evidenceByObservation.get(record);

function normalizeObservation(raw) {
  let evidence = null;
  if (!isPlainObject(raw)) return null;
  const channel = channelOf(raw);
  if (channel === null) return null;
  const role = roleOf(raw, channel);
  let stableDeviceId = null;
  let identitySource = null;
  let identityVerified = false;
  let identityReason = null;
  let auxiliary = null;
  let resolvedRole = role;
  if (isPlainObject(raw.evidence)) {
    const input = { ...raw.evidence };
    if (input.role === undefined && role !== null) input.role = role;
    const issued = createHostEvidence(input);
    if (issued !== null && typeof issued === 'object' && issued.ok === true) {
      const derived = createStableDeviceId({ role: input.role, hostEvidence: issued });
      if (derived !== null && typeof derived === 'object' && derived.ok === true) {
        stableDeviceId = derived.stableDeviceId;
        identitySource = derived.identitySource;
        identityVerified = true;
        evidence = issued;
        resolvedRole = derived.role;
        auxiliary = {
          vidPid: derived.auxiliary?.vidPid ?? null,
          instanceContext: derived.auxiliary?.instanceContext ?? null,
        };
      } else {
        identityReason = safeToken(derived?.reason ?? derived?.code, 64) ?? 'unstable-device-id';
      }
    } else {
      identityReason = safeToken(issued?.reason ?? issued?.code, 64) ?? 'unstable-device-id';
    }
  }
  let ssh = normalizeSsh(raw);
  if (ssh !== null && channel === 'ssh' && identityVerified && typeof stableDeviceId === 'string') {
    // Trusted SSH evidence carries host identity; mirror it into the derived SSH state so
    // deriveSshStatus can confirm the same identity without trusting raw observation fields.
    const match = /^bench-v1:ssh:ssh-host:([a-z][a-z0-9-]{0,63}):(.+)$/u.exec(stableDeviceId);
    if (match !== null) {
      const needsHostRef = typeof ssh.hostRef !== 'string';
      const needsFingerprint = typeof ssh.hostKeyFingerprint !== 'string';
      if (needsHostRef || needsFingerprint) {
        ssh = Object.freeze({
          ...ssh,
          ...(needsHostRef ? { hostRef: match[1] } : {}),
          ...(needsFingerprint && match[2].startsWith('sha256-')
            ? {
              hostKeyFingerprint: `SHA256:${match[2].slice('sha256-'.length).replace(/-/gu, '+').replace(/_/gu, '/')}`,
            }
            : {}),
        });
      }
    }
  }
  const debug = normalizeDebug(raw);
  const clues = safeClues(raw);
  const occupied = raw.occupied === true || ssh?.sessionOccupied === true;
  const occupiedReason = occupied
    ? (safeToken(raw.occupiedReason, 64) ?? 'session-occupied')
    : null;
  const online = raw.online === true || (channel === 'ssh' && ssh?.reachable === true);
  const candidateSource = safeToken(raw.candidateSource, 64)
    ?? (identityVerified ? null : safeToken(raw.untrustedSource, 64));
  const providedCandidateId = safeToken(raw.candidateId, 128);
  const candidateId = identityVerified ? stableDeviceId : (providedCandidateId
    ?? `candidate-${sha256Hex(JSON.stringify({
      channel,
      role,
      candidateSource,
      clues,
      ssh,
      debug,
    })).slice(0, 16)}`);
  const capabilities = Array.isArray(raw.capabilities)
    ? Object.freeze(raw.capabilities.filter((entry) => typeof entry === 'string' && entry.length <= 64))
    : Object.freeze([]);
  const observation = Object.freeze({
    channel,
    role: resolvedRole,
    stableDeviceId,
    identitySource,
    identityVerified,
    identityReason,
    auxiliary: auxiliary === null ? null : Object.freeze(auxiliary),
    candidateId,
    candidateSource,
    clues,
    occupied,
    occupiedReason,
    online,
    ssh,
    debug,
    capabilities,
    ambiguous: raw.ambiguous === true,
  });
  if (evidence) evidenceByObservation.set(observation, evidence);
  return observation;
}

function mergeDebug(records) {
  const merged = {
    active: false,
    debugSessionActive: false,
    targetVerified: false,
    probeProtocolSupportsRtt: false,
    controlBlockFound: false,
    targetReset: false,
    controlBlockConflict: false,
    debugSessionConflict: false,
    debugSessionRef: null,
    targetRef: null,
  };
  for (const record of records) {
    const debug = record.debug;
    if (debug === null || debug === undefined) continue;
    for (const key of [
      'active', 'debugSessionActive', 'targetVerified', 'probeProtocolSupportsRtt',
      'controlBlockFound', 'targetReset', 'controlBlockConflict', 'debugSessionConflict',
    ]) {
      if (debug[key] === true) merged[key] = true;
    }
    if (merged.debugSessionRef === null && debug.debugSessionRef !== null) merged.debugSessionRef = debug.debugSessionRef;
    if (merged.targetRef === null && debug.targetRef !== null) merged.targetRef = debug.targetRef;
  }
  return merged;
}

function mergeSsh(records) {
  let merged = null;
  for (const record of records) {
    if (record.ssh !== null && record.ssh !== undefined) {
      if (merged === null) merged = { ...record.ssh };
      else {
        for (const key of ['configured', 'trustedDiscovery', 'reachable', 'hostKeyVerified', 'authReady', 'sessionOccupied']) {
          if (record.ssh[key] === true) merged[key] = true;
        }
        for (const key of ['hostRef', 'hostKeyFingerprint', 'fingerprint', 'credentialRef']) {
          if (merged[key] === undefined && record.ssh[key] !== undefined) merged[key] = record.ssh[key];
        }
      }
    }
  }
  return merged;
}

function groupRecords(records) {
  const groups = new Map();
  const unverified = [];
  for (const record of records) {
    if (record === null) continue;
    if (!record.identityVerified || record.stableDeviceId === null) {
      unverified.push(record);
      continue;
    }
    let group = groups.get(record.stableDeviceId);
    if (group === undefined) {
      group = { stableDeviceId: record.stableDeviceId, records: [], ambiguous: false };
      groups.set(record.stableDeviceId, group);
    }
    group.records.push(record);
    if (record.ambiguous || group.records.length > 1) group.ambiguous = true;
    const first = group.records[0];
    if (first.auxiliary !== null && record.auxiliary !== null) {
      if ((first.auxiliary.vidPid !== null && record.auxiliary.vidPid !== null
          && first.auxiliary.vidPid !== record.auxiliary.vidPid)
        || (first.auxiliary.instanceContext !== null && record.auxiliary.instanceContext !== null
          && first.auxiliary.instanceContext !== record.auxiliary.instanceContext)) {
        group.ambiguous = true;
      }
    }
  }
  return { groups, unverified };
}

function fallbackCard(channel, bound, identityStatus, bindable) {
  return {
    channel,
    bound,
    ...(bindable === undefined ? {} : { bindable }),
    identityStatus,
    liveState: 'offline',
    status: 'offline',
    available: false,
    verifiedCapabilities: [],
    unverifiedCapabilities: [...CARD_CAPABILITIES[channel]],
    availableActions: [],
    preconditions: ['valid-card'],
    reason: 'card-invalid',
  };
}

function checkedCard(channel, card) {
  const problem = channelCardProblem(card);
  if (problem === null) return card;
  return fallbackCard(channel, card.bound === true, card.identityStatus ?? 'unbound', card.bindable);
}

function unavailableCard(channel, {
  bound = false,
  identityStatus = bound ? 'bound' : 'unbound',
  bindable = channel !== 'debug' && channel !== 'rtt',
  liveState = 'offline',
  status = 'offline',
  reason = 'not-bound',
  preconditions = ['bound'],
  occupied = undefined,
  occupiedReason = undefined,
  derived = undefined,
  unverifiedCapabilities = undefined,
} = {}) {
  const card = {
    channel,
    bound,
    ...(bindable === undefined ? {} : { bindable }),
    ...(derived === undefined ? {} : { derived }),
    identityStatus,
    liveState,
    status,
    available: false,
    verifiedCapabilities: [],
    unverifiedCapabilities: [...(unverifiedCapabilities ?? CARD_CAPABILITIES[channel])],
    availableActions: [],
    preconditions: [...preconditions],
    reason,
    ...(occupied === undefined ? {} : { occupied }),
    ...(occupiedReason === undefined ? {} : { occupiedReason }),
  };
  return checkedCard(channel, card);
}

function regularCard(channel, { bound, observation, binding, occupiedOther = false, ambiguous = false }) {
  const bindable = channel !== 'debug';
  if (ambiguous) {
    return unavailableCard(channel, {
      bound,
      identityStatus: bound ? 'bound' : 'candidate-unverified',
      bindable,
      liveState: 'ambiguous',
      status: 'unverified',
      reason: 'device-ambiguous',
      preconditions: ['resolve-ambiguity'],
    });
  }
  if (occupiedOther) {
    return unavailableCard(channel, {
      bound,
      identityStatus: bound ? 'bound' : 'candidate-unverified',
      bindable,
      liveState: 'occupied',
      status: 'unverified',
      reason: 'other-project-occupied',
      preconditions: ['release-occupancy'],
      occupied: true,
      occupiedReason: 'other-project-occupied',
    });
  }
  if (binding === null || binding === undefined) {
    return unavailableCard(channel, {
      bound: false,
      identityStatus: 'unbound',
      bindable,
      reason: 'not-bound',
      preconditions: ['bound'],
    });
  }
  if (observation === null || observation === undefined) {
    return unavailableCard(channel, {
      bound: true,
      identityStatus: 'bound',
      bindable,
      reason: 'bound-offline',
      preconditions: ['device-online'],
    });
  }
  if (observation.occupied) {
    return unavailableCard(channel, {
      bound: true,
      identityStatus: 'bound',
      bindable,
      liveState: 'occupied',
      status: 'unverified',
      reason: 'channel-occupied',
      preconditions: ['release-occupancy'],
      occupied: true,
      occupiedReason: observation.occupiedReason ?? 'session-occupied',
    });
  }
  if (observation.online !== true) {
    return unavailableCard(channel, {
      bound: true,
      identityStatus: 'bound',
      bindable,
      reason: 'channel-offline',
      preconditions: ['device-online'],
    });
  }
  if (observation.identityVerified !== true) {
    return unavailableCard(channel, {
      bound: true,
      identityStatus: 'bound',
      bindable,
      liveState: 'unverified',
      status: 'unverified',
      reason: observation.identityReason ?? 'identity-unverified',
      preconditions: ['identity-verified'],
    });
  }
  const allow = CARD_CAPABILITIES[channel];
  const reported = Array.isArray(observation.capabilities)
    ? observation.capabilities.filter((capability) => allow.includes(capability))
    : [];
  const verified = ONLINE_VERIFIED[channel].filter((capability) => reported.includes(capability));
  if (reported.length === 0 || verified.length === 0) {
    // Online observation without reported/verified capabilities must not inherit
    // executable status: keep it unverified with ONLINE_UNVERIFIED as the unverified set.
    return unavailableCard(channel, {
      bound: true,
      identityStatus: 'bound',
      bindable,
      liveState: 'unverified',
      status: 'unverified',
      reason: 'capabilities-unverified',
      preconditions: ['verified-capabilities'],
      unverifiedCapabilities: ONLINE_UNVERIFIED[channel],
    });
  }
  const verifiedCapabilities = [...verified];
  const actions = [...CHANNEL_ACTIONS[channel]];
  if (channel === 'debug' && observation.debug?.active !== true) {
    actions.splice(actions.indexOf('debug-close'), 1);
  }
  const card = {
    channel,
    bound: true,
    bindable,
    identityStatus: 'bound',
    liveState: 'verified-online',
    status: 'online',
    available: true,
    verifiedCapabilities,
    unverifiedCapabilities: allow.filter((capability) => !verifiedCapabilities.includes(capability)),
    availableActions: actions,
    preconditions: [],
    reason: null,
    ...(observation.occupied ? { occupied: true } : {}),
  };
  return checkedCard(channel, card);
}

function parsedSshBinding(binding) {
  const match = typeof binding?.stableDeviceId === 'string'
    ? /^bench-v1:ssh:ssh-host:([a-z][a-z0-9-]{0,63}):(.+)$/u.exec(binding.stableDeviceId)
    : null;
  return {
    hostRef: typeof binding?.hostRef === 'string' ? binding.hostRef : (match === null ? null : match[1]),
    hostKeyFingerprint: typeof binding?.hostKeyFingerprint === 'string'
      ? binding.hostKeyFingerprint
      : (match === null ? null : match[2]),
  };
}

function sshCard({ bound, observation, binding, occupiedOther = false, ambiguous = false }) {
  if (binding === null && (observation === null || observation === undefined) && !occupiedOther && !ambiguous) {
    return unavailableCard('ssh', {
      bound: false,
      identityStatus: 'unbound',
      bindable: true,
      reason: 'not-bound',
      preconditions: ['bound'],
    });
  }
  if (ambiguous) {
    return unavailableCard('ssh', {
      bound,
      identityStatus: bound ? 'bound' : 'candidate-unverified',
      bindable: true,
      liveState: 'ambiguous',
      status: 'unverified',
      reason: 'device-ambiguous',
      preconditions: ['resolve-ambiguity'],
    });
  }
  if (occupiedOther) {
    return unavailableCard('ssh', {
      bound: false,
      identityStatus: 'candidate-unverified',
      bindable: true,
      liveState: 'occupied',
      status: 'unverified',
      reason: 'other-project-occupied',
      preconditions: ['release-occupancy'],
      occupied: true,
      occupiedReason: 'other-project-occupied',
    });
  }
  let input;
  if (binding !== null && binding !== undefined) {
    const parsed = parsedSshBinding(binding);
    input = {
      configured: true,
      trustedDiscovery: true,
      reachable: observation?.ssh?.reachable === true || observation?.online === true,
      hostKeyVerified: observation?.ssh?.hostKeyVerified === true,
      authReady: observation?.ssh?.authReady === true,
      sessionOccupied: observation?.occupied === true || observation?.ssh?.sessionOccupied === true,
      ...(parsed.hostRef === null ? {} : { hostRef: parsed.hostRef }),
      ...(parsed.hostKeyFingerprint === null ? {} : { hostKeyFingerprint: parsed.hostKeyFingerprint }),
      ...(typeof binding.credentialRef === 'string' ? { credentialRef: binding.credentialRef } : {}),
      ...(typeof binding.stableDeviceId === 'string' ? { stableDeviceId: binding.stableDeviceId } : {}),
      ...(observation?.occupiedReason ? { occupiedReason: observation.occupiedReason } : {}),
    };
  } else if (observation === null || observation === undefined) {
    input = { configured: false, trustedDiscovery: false, reachable: false };
  } else {
    const ssh = observation.ssh ?? {};
    input = {
      configured: ssh.configured === true,
      trustedDiscovery: ssh.trustedDiscovery === true,
      reachable: ssh.reachable === true || observation.online === true,
      hostKeyVerified: ssh.hostKeyVerified === true,
      authReady: ssh.authReady === true,
      sessionOccupied: ssh.sessionOccupied === true || observation.occupied === true,
      ...(ssh.hostRef === undefined ? {} : { hostRef: ssh.hostRef }),
      ...(ssh.hostKeyFingerprint === undefined ? {} : { hostKeyFingerprint: ssh.hostKeyFingerprint }),
      ...(ssh.fingerprint === undefined ? {} : { fingerprint: ssh.fingerprint }),
      ...(ssh.credentialRef === undefined ? {} : { credentialRef: ssh.credentialRef }),
      ...(observation.occupiedReason ? { occupiedReason: observation.occupiedReason } : {}),
    };
  }
  const derived = deriveSshStatus(input);
  const card = { ...derived };
  const problem = channelCardProblem(card);
  if (problem !== null) {
    return unavailableCard('ssh', {
      bound,
      identityStatus: bound ? 'bound' : 'candidate-unverified',
      bindable: true,
      reason: 'ssh-unverified',
      preconditions: ['trusted-identity'],
    });
  }
  return card;
}

function rttCard({ observation }) {
  const debug = observation?.debug ?? null;
  const input = debug === null ? {} : {
    probeProtocolSupportsRtt: debug.probeProtocolSupportsRtt === true,
    debugSessionActive: debug.debugSessionActive === true,
    targetVerified: debug.targetVerified === true,
    controlBlockFound: debug.controlBlockFound === true,
    targetReset: debug.targetReset === true,
    controlBlockConflict: debug.controlBlockConflict === true,
    debugSessionConflict: debug.debugSessionConflict === true,
    debugSessionRef: debug.debugSessionRef,
    targetRef: debug.targetRef,
  };
  const derived = deriveRttChannel(input);
  const card = { ...derived };
  const problem = channelCardProblem(card);
  if (problem !== null) {
    return unavailableCard('rtt', {
      bound: false,
      identityStatus: 'unbound',
      bindable: false,
      derived: true,
      reason: 'rtt-unverified',
      preconditions: ['debug-session-active'],
    });
  }
  return card;
}

function channelCardsForBinding(bench, groupForStableId) {
  const bindingsByRole = new Map();
  for (const binding of bench.bindings ?? []) {
    if (binding !== null && typeof binding === 'object') bindingsByRole.set(binding.role, binding);
  }
  const cards = {};
  const probeBinding = bindingsByRole.get('probe') ?? null;
  const probeGroup = probeBinding === null ? null : (groupForStableId.get(probeBinding.stableDeviceId) ?? null);
  const debugRecord = probeGroup === null ? null : mergeRecordsForChannel(probeGroup.records, 'debug');
  for (const channel of CHANNEL_KEYS) {
    const role = channel === 'debug' ? 'probe' : channel === 'rtt' ? null : channel;
    const binding = role === null ? null : (bindingsByRole.get(role) ?? null);
    const group = binding === null ? null : (groupForStableId.get(binding.stableDeviceId) ?? null);
    const record = group === null ? null : mergeRecordsForChannel(group.records, channel);
    if (channel === 'rtt') {
      // RTT is a derived debug capability: it follows the probe/debug observation only.
      cards.rtt = rttCard({ observation: debugRecord });
    } else if (channel === 'ssh') {
      cards.ssh = sshCard({
        bound: binding !== null,
        observation: record,
        binding,
        ambiguous: group?.ambiguous === true,
      });
    } else if (channel === 'debug') {
      cards.debug = regularCard('debug', {
        bound: binding !== null,
        observation: debugRecord,
        binding,
        ambiguous: probeGroup?.ambiguous === true,
      });
    } else {
      cards[channel] = regularCard(channel, {
        bound: binding !== null,
        observation: record,
        binding,
        ambiguous: group?.ambiguous === true,
      });
    }
  }
  return cards;
}

function mergeRecordsForChannel(records, channel) {
  if (!Array.isArray(records) || records.length === 0) return null;
  const relevant = records.filter((record) => record.channel === channel
    || (channel === 'debug' && (record.channel === 'debug' || record.role === 'probe' || record.debug?.probeProtocolSupportsRtt === true)));
  const list = relevant.length > 0 ? relevant : records;
  const first = list[0];
  return {
    channel: first.channel,
    role: first.role,
    stableDeviceId: first.stableDeviceId,
    identitySource: first.identitySource,
    identityVerified: first.identityVerified,
    identityReason: first.identityReason,
    occupied: list.some((record) => record.occupied),
    occupiedReason: list.find((record) => record.occupied)?.occupiedReason ?? null,
    online: list.some((record) => record.online),
    ssh: mergeSsh(list),
    debug: mergeDebug(list),
    capabilities: first.capabilities,
  };
}

function candidateStatusOf(record, group, ownershipStatus) {
  if (record.ambiguous || group?.ambiguous === true) return 'ambiguous';
  if (ownershipStatus === 'other-project') return 'occupied';
  if (record.occupied) return 'occupied';
  if (record.identityVerified) return DISCOVERY_STATUSES.IDENTITY_VERIFIED;
  if (record.candidateSource !== null) return DISCOVERY_STATUSES.CANDIDATE;
  return DISCOVERY_STATUSES.HOST_INTERFACE_SEEN;
}

function candidateCards(channel, observation, { occupiedOther, ambiguous }) {
  const cards = {};
  for (const key of CHANNEL_KEYS) {
    if (key === channel) continue;
    if (key === 'rtt') cards.rtt = unavailableCard('rtt', { bindable: false, derived: true, reason: 'rtt-not-derived', preconditions: ['debug-session-active'] });
    else if (key === 'ssh') cards.ssh = sshCard({ bound: false, observation: null, binding: null, occupiedOther: false, ambiguous: false });
    else cards[key] = unavailableCard(key, { bindable: key !== 'debug', reason: 'not-bound', preconditions: ['bound'] });
  }
  if (channel === 'ssh') {
    cards.ssh = sshCard({
      bound: false,
      observation: occupiedOther ? null : observation,
      binding: null,
      occupiedOther,
      ambiguous,
    });
  } else if (channel === 'debug') {
    cards.debug = candidateDebugCard(observation, { occupiedOther, ambiguous });
    cards.rtt = occupiedOther || ambiguous ? cards.rtt : rttCard({ observation });
  } else {
    cards[channel] = candidateRegularCard(channel, observation, { occupiedOther, ambiguous });
  }
  // Recompute RTT for debug candidates with occupied/ambiguous flags.
  if (channel === 'debug' && (occupiedOther || ambiguous)) {
    cards.rtt = unavailableCard('rtt', {
      bindable: false,
      derived: true,
      liveState: ambiguous ? 'ambiguous' : 'occupied',
      status: 'unverified',
      reason: ambiguous ? 'device-ambiguous' : 'other-project-occupied',
      preconditions: [ambiguous ? 'resolve-ambiguity' : 'release-occupancy'],
    });
  }
  return cards;
}

function candidateDebugCard(observation, { occupiedOther, ambiguous }) {
  if (ambiguous) {
    return unavailableCard('debug', {
      bound: false,
      identityStatus: 'candidate-unverified',
      bindable: false,
      liveState: 'ambiguous',
      status: 'unverified',
      reason: 'device-ambiguous',
      preconditions: ['resolve-ambiguity'],
    });
  }
  if (occupiedOther || observation?.occupied === true) {
    return unavailableCard('debug', {
      bound: false,
      identityStatus: 'candidate-unverified',
      bindable: false,
      liveState: 'occupied',
      status: 'unverified',
      reason: occupiedOther ? 'other-project-occupied' : 'channel-occupied',
      preconditions: ['release-occupancy'],
      occupied: true,
      occupiedReason: occupiedOther ? 'other-project-occupied' : (observation.occupiedReason ?? 'session-occupied'),
    });
  }
  if (observation === null || observation === undefined) {
    return unavailableCard('debug', { bound: false, identityStatus: 'unbound', bindable: false, reason: 'not-observed', preconditions: ['device-online'] });
  }
  if (observation.online !== true) {
    return unavailableCard('debug', {
      bound: false,
      identityStatus: observation.identityVerified ? 'unbound' : 'candidate-unverified',
      bindable: false,
      reason: 'channel-offline',
      preconditions: ['device-online'],
    });
  }
  return unavailableCard('debug', {
    bound: false,
    identityStatus: observation.identityVerified ? 'unbound' : 'candidate-unverified',
    bindable: false,
    liveState: observation.identityVerified ? 'host-interface-seen' : 'candidate',
    status: 'unverified',
    reason: observation.identityVerified ? 'not-bound' : 'identity-unverified',
    preconditions: observation.identityVerified ? ['bound'] : ['trusted-identity', 'bound'],
  });
}

function candidateRegularCard(channel, observation, { occupiedOther, ambiguous }) {
  if (ambiguous) {
    return unavailableCard(channel, {
      bound: false,
      identityStatus: 'candidate-unverified',
      bindable: true,
      liveState: 'ambiguous',
      status: 'unverified',
      reason: 'device-ambiguous',
      preconditions: ['resolve-ambiguity'],
    });
  }
  if (occupiedOther || observation?.occupied === true) {
    return unavailableCard(channel, {
      bound: false,
      identityStatus: 'candidate-unverified',
      bindable: true,
      liveState: 'occupied',
      status: 'unverified',
      reason: occupiedOther ? 'other-project-occupied' : 'channel-occupied',
      preconditions: ['release-occupancy'],
      occupied: true,
      occupiedReason: occupiedOther ? 'other-project-occupied' : (observation?.occupiedReason ?? 'session-occupied'),
    });
  }
  if (observation === null || observation === undefined) {
    return unavailableCard(channel, { bound: false, identityStatus: 'unbound', bindable: true, reason: 'not-observed', preconditions: ['device-online'] });
  }
  if (observation.online !== true) {
    return unavailableCard(channel, {
      bound: false,
      identityStatus: observation.identityVerified ? 'unbound' : 'candidate-unverified',
      bindable: true,
      reason: 'channel-offline',
      preconditions: ['device-online'],
    });
  }
  return unavailableCard(channel, {
    bound: false,
    identityStatus: observation.identityVerified ? 'unbound' : 'candidate-unverified',
    bindable: true,
    liveState: observation.identityVerified ? 'host-interface-seen' : 'candidate',
    status: 'unverified',
    reason: observation.identityVerified ? 'not-bound' : 'identity-unverified',
    preconditions: observation.identityVerified ? ['bound'] : ['trusted-identity', 'bound'],
  });
}

function candidateEntry(record, group, ownershipStatus) {
  const ambiguous = record.ambiguous || group?.ambiguous === true;
  const otherOccupied = ownershipStatus === 'other-project';
  const status = candidateStatusOf(record, group, ownershipStatus);
  const identityVerified = record.identityVerified === true && !otherOccupied;
  const available = status === DISCOVERY_STATUSES.IDENTITY_VERIFIED
    && record.online === true
    && record.occupied !== true
    && ambiguous !== true
    && otherOccupied !== true;
  let reason = null;
  if (status === DISCOVERY_STATUSES.AMBIGUOUS) reason = 'device-ambiguous';
  else if (otherOccupied) reason = 'other-project-occupied';
  else if (record.occupied) reason = 'channel-occupied';
  else if (status === DISCOVERY_STATUSES.IDENTITY_VERIFIED && record.online !== true) reason = 'channel-offline';
  else if (status === DISCOVERY_STATUSES.CANDIDATE) reason = 'untrusted-identity';
  else if (status === DISCOVERY_STATUSES.HOST_INTERFACE_SEEN) reason = 'identity-unverified';
  const cardObservation = otherOccupied ? null : record;
  const cards = candidateCards(record.channel, cardObservation, { occupiedOther: otherOccupied, ambiguous });
  const preconditions = available
    ? []
    : (reason === 'device-ambiguous' ? ['resolve-ambiguity']
      : otherOccupied ? ['release-occupancy']
        : reason === 'channel-occupied' ? ['release-occupancy']
          : reason === 'channel-offline' ? ['device-online']
            : reason === 'untrusted-identity' ? ['trusted-identity', 'bound']
              : reason === 'identity-unverified' ? ['identity-verified', 'bound']
                : ['bound']);
  const entry = {
    candidateId: record.candidateId,
    channel: record.channel,
    role: record.role,
    status,
    identityStatus: identityVerified ? 'unbound' : 'candidate-unverified',
    identityVerified,
    ...(identityVerified ? {
      stableDeviceId: record.stableDeviceId,
      identitySource: record.identitySource,
    } : {}),
    candidateSource: record.candidateSource,
    online: record.online === true,
    occupied: otherOccupied || record.occupied === true,
    ambiguous: ambiguous === true ? true : undefined,
    available,
    allowedToBind: available,
    reason,
    preconditions,
    channels: cards,
  };
  if (entry.ambiguous === undefined) delete entry.ambiguous;
  return entry;
}

function persistedSlots(bench, projectKey) {
  if (bench?.projectKey !== projectKey || !Array.isArray(bench.bindings)) return null;
  const slots = bench.bindings
    .filter((binding) => ['probe', 'serial', 'power', 'logic'].includes(binding?.role))
    .map(({ role, stableDeviceId, identitySource }) => ({ role, stableDeviceId, identitySource }));
  // Read-only persisted identities carry no live Host evidence.
  const checked = validateBindings(slots, undefined, false);
  return checked.ok ? checked.bindings : null;
}

function benchEntry(bench, groupForStableId) {
  const cards = channelCardsForBinding(bench, groupForStableId);
  const boundBindings = Array.isArray(bench.bindings) ? bench.bindings : [];
  const groups = boundBindings
    .map((binding) => groupForStableId.get(binding.stableDeviceId) ?? null)
    .filter((group) => group !== null);
  const ambiguous = groups.some((group) => group.ambiguous === true);
  const online = !ambiguous && (BINDABLE_CHANNELS.some((channel) => cards[channel]?.status === 'online')
    || cards.debug?.status === 'online');
  const occupied = BINDABLE_CHANNELS.some((channel) => cards[channel]?.occupied === true);
  let status;
  if (ambiguous) status = DISCOVERY_STATUSES.AMBIGUOUS;
  else if (online) status = DISCOVERY_STATUSES.BOUND_ONLINE;
  else if (occupied) status = DISCOVERY_STATUSES.OCCUPIED;
  else status = DISCOVERY_STATUSES.BOUND_OFFLINE;
  const reason = ambiguous ? 'device-ambiguous'
    : online ? null
      : occupied ? 'channel-occupied'
        : 'bound-offline';
  return {
    benchId: bench.benchId,
    alias: bench.alias,
    targetId: bench.targetId,
    profileRef: bench.profileRef,
    bindingRevision: bench.bindingRevision,
    status,
    online,
    occupied,
    ambiguous,
    available: online && !ambiguous,
    reason,
    channels: cards,
  };
}

/**
 * @typedef {{benchId:string, bindingRevision:number, role:string,
 *   profileRef:string, deviceRef:string, probeRef?:string}} BenchResolution
 * Resolve against one registry read and its corresponding channel cards. A probe
 * serial is never a target UID. Only the confirmed target supplies deviceRef.
 */
function resolveBoundBench(entries, records, { benchId, role = 'target' }) {
  const reject = (code, reason) => failure(code, 'Cannot resolve bound bench', { details: { reason } });
  const matches = benchId === undefined ? entries : entries.filter((entry) => entry.benchId === benchId);
  if (matches.length > 1) return reject(BENCH_ERROR_CODES.DEVICE_AMBIGUOUS, 'multiple-benches');
  const [entry] = matches;
  if (!entry) return reject(BENCH_MCP_ERROR_CODES.NOT_FOUND, 'bench-not-found');
  if (entry.ambiguous) return reject(BENCH_ERROR_CODES.DEVICE_AMBIGUOUS, 'device-ambiguous');
  const channel = role === 'probe' ? 'debug' : role;
  if (role !== 'target' && (!BINDABLE_CHANNEL_ROLES.includes(role) || !Object.hasOwn(entry.channels, channel))) {
    return reject('tool/invalid-arguments', 'invalid-role');
  }
  const card = role === 'target' ? null : entry.channels[channel];
  if (card?.occupied || (!entry.available && entry.occupied)) {
    return reject(BENCH_ERROR_CODES.DEVICE_IN_USE, 'channel-occupied');
  }
  if (!entry.available || (card && card.status !== 'online')) {
    return reject(BENCH_MCP_ERROR_CODES.OFFLINE, card?.reason ?? 'bound-offline');
  }
  const target = normalizeTargetId(entry.targetId);
  if (!target.ok || target.profileRef !== entry.profileRef) {
    return reject(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'target-unverified');
  }
  const record = records.find((item) => item.benchId === entry.benchId);
  for (const binding of record.bindings) {
    if (binding.deviceRef !== undefined && normalizeTargetId(binding.deviceRef).targetId !== target.targetId) {
      return reject(BENCH_ERROR_CODES.IDENTITY_MISMATCH, 'binding-target-mismatch');
    }
  }
  /** @type {BenchResolution} */
  const value = {
    benchId: entry.benchId,
    bindingRevision: entry.bindingRevision,
    role,
    profileRef: target.profileRef,
    deviceRef: target.targetId,
  };
  if ((role === 'target' || role === 'probe') && entry.channels.debug.status === 'online') {
    const ref = record.bindings.find((binding) => binding.role === 'probe')?.probeRef;
    if (typeof ref === 'string' && OPAQUE_REF_PATTERN.test(ref)) value.probeRef = ref;
    else if (role === 'probe') return reject(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'probe-ref-unavailable');
  }
  return { ok: true, value };
}

function snapshotForService(snapshot) {
  const { groups, unverified } = groupRecords(snapshot.records);
  return { groups, unverified };
}

/**
 * Shared read-only discovery service.
 * Observation runs on Host startup, hotplug notification (debounced) and low-frequency rescan.
 * An explicit enumerator is required; failures, timeouts, cancellation and partial results
 * invalidate the snapshot so stale observations never claim online/ready state.
 */
export function createBenchDiscovery({
  readDeviceDirectory = null,
  registry = null,
  now = Date.now,
  rescanIntervalMs = BENCH_DISCOVERY_DEFAULT_RESCAN_MS,
  hotplugDebounceMs = BENCH_DISCOVERY_DEFAULT_HOTPLUG_DEBOUNCE_MS,
  enumerateTimeoutMs = BENCH_DISCOVERY_DEFAULT_ENUMERATE_TIMEOUT_MS,
  staleAfterMs = rescanIntervalMs * 3,
  scheduler = null,
} = {}) {
  if (typeof readDeviceDirectory !== 'function') {
    throw new TypeError('createBenchDiscovery requires an explicit readDeviceDirectory enumerator');
  }
  const enumerate = readDeviceDirectory;
  const resolvedTimeoutMs = Number.isFinite(enumerateTimeoutMs) && enumerateTimeoutMs > 0
    ? enumerateTimeoutMs
    : BENCH_DISCOVERY_DEFAULT_ENUMERATE_TIMEOUT_MS;
  const timerSetInterval = typeof scheduler?.setInterval === 'function'
    ? scheduler.setInterval.bind(scheduler)
    : (fn, ms) => globalThis.setInterval(fn, ms);
  const timerClearInterval = typeof scheduler?.clearInterval === 'function'
    ? scheduler.clearInterval.bind(scheduler)
    : (handle) => globalThis.clearInterval(handle);
  const timerSetTimeout = typeof scheduler?.setTimeout === 'function'
    ? scheduler.setTimeout.bind(scheduler)
    : (fn, ms) => globalThis.setTimeout(fn, ms);
  const timerClearTimeout = typeof scheduler?.clearTimeout === 'function'
    ? scheduler.clearTimeout.bind(scheduler)
    : (handle) => globalThis.clearTimeout(handle);

  let current = null;
  let generation = 0;
  let running = false;
  let stopped = false;
  let lifecycleEpoch = 0;
  let intervalHandle = null;
  let hotplugHandle = null;
  let inFlight = null;
  let activeController = null;
  let lastError = null;
  let rescanCount = 0;

  function unref(handle) {
    if (handle !== null && typeof handle === 'object' && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  function invalidateSnapshot() {
    current = null;
  }

  function observationFailure(reason, message) {
    return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, message, {
      details: { reason },
    });
  }

  async function doRefresh(signal = null, epoch = lifecycleEpoch) {
    if (stopped || epoch !== lifecycleEpoch || (signal !== null && signal.aborted === true)) {
      lastError = 'cancelled';
      invalidateSnapshot();
      return observationFailure('cancelled', 'read-only device observation was cancelled');
    }
    const controller = new AbortController();
    activeController = controller;
    let raw;
    try {
      const enumeration = Promise.resolve().then(() => enumerate({ now: now(), signal: controller.signal }));
      enumeration.catch(() => {});
      raw = await new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        let onAbort = null;
        let onControllerAbort = null;
        const settle = (fn, value) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            globalThis.clearTimeout(timer);
            timer = null;
          }
          if (signal !== null && onAbort !== null && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onAbort);
          }
          if (onControllerAbort !== null) {
            controller.signal.removeEventListener('abort', onControllerAbort);
          }
          fn(value);
        };
        timer = globalThis.setTimeout(() => {
          const error = new Error('enumeration timed out');
          error.code = 'enumeration-timeout';
          settle(reject, error);
          controller.abort();
        }, resolvedTimeoutMs);
        unref(timer);
        onControllerAbort = () => {
          const error = new Error('enumeration cancelled');
          error.code = 'enumeration-cancelled';
          settle(reject, error);
        };
        controller.signal.addEventListener('abort', onControllerAbort, { once: true });
        onAbort = () => {
          const error = new Error('enumeration cancelled');
          error.code = 'enumeration-cancelled';
          settle(reject, error);
          controller.abort();
        };
        if (signal !== null && typeof signal.addEventListener === 'function') {
          if (signal.aborted === true) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        enumeration.then((value) => settle(resolve, value), (error) => settle(reject, error));
      });
    } catch (error) {
      if (activeController === controller) activeController = null;
      invalidateSnapshot();
      if (error?.code === 'enumeration-timeout') {
        lastError = 'enumeration-timeout';
        return observationFailure('enumeration-timeout', 'read-only device observation timed out');
      }
      if (stopped || epoch !== lifecycleEpoch || error?.code === 'enumeration-cancelled' || error?.name === 'AbortError') {
        lastError = 'cancelled';
        return observationFailure('cancelled', 'read-only device observation was cancelled');
      }
      lastError = 'enumeration-failed';
      const cause = safeToken(error?.code, 64);
      return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'read-only device observation failed', {
        details: { reason: 'enumeration-failed', ...(cause === null ? {} : { cause }) },
      });
    }
    if (activeController === controller) activeController = null;
    if (stopped || epoch !== lifecycleEpoch || controller.signal.aborted === true) {
      invalidateSnapshot();
      lastError = 'cancelled';
      return observationFailure('cancelled', 'read-only device observation was cancelled');
    }
    if (raw === null || typeof raw !== 'object') {
      invalidateSnapshot();
      lastError = 'invalid-enumeration-result';
      return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'read-only device observation returned an invalid result', {
        details: { reason: 'invalid-enumeration-result' },
      });
    }
    let rawInterfaces;
    let rawCandidates;
    if (Array.isArray(raw)) {
      rawInterfaces = raw;
      rawCandidates = [];
    } else {
      const errorList = raw.errors;
      const hasErrors = Array.isArray(errorList) ? errorList.length > 0 : (errorList !== undefined && errorList !== null);
      const partial = raw.partial === true || (raw.partial !== undefined && raw.partial !== null && raw.partial !== false);
      if (partial || hasErrors) {
        invalidateSnapshot();
        const reason = partial ? 'enumeration-partial' : 'enumeration-errors';
        lastError = reason;
        return observationFailure(
          reason,
          partial ? 'read-only device observation was partial' : 'read-only device observation reported errors',
        );
      }
      rawInterfaces = Array.isArray(raw.interfaces) ? raw.interfaces : null;
      rawCandidates = Array.isArray(raw.candidates) ? raw.candidates : [];
      if (rawInterfaces === null) {
        invalidateSnapshot();
        lastError = 'invalid-enumeration-result';
        return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'read-only device observation returned an invalid result', {
          details: { reason: 'invalid-enumeration-result' },
        });
      }
    }
    const records = [];
    for (const rawRecord of [...rawInterfaces, ...rawCandidates]) {
      const normalized = normalizeObservation(rawRecord);
      if (normalized !== null) records.push(normalized);
    }
    if (stopped || epoch !== lifecycleEpoch || controller.signal.aborted === true) {
      invalidateSnapshot();
      lastError = 'cancelled';
      return observationFailure('cancelled', 'read-only device observation was cancelled');
    }
    generation += 1;
    rescanCount += 1;
    lastError = null;
    current = Object.freeze({
      generation,
      observedAt: now(),
      records: Object.freeze(records),
      staleAfterMs,
    });
    return { ok: true, snapshot: current };
  }

  function refresh(options = {}) {
    if (stopped) {
      lastError = 'cancelled';
      invalidateSnapshot();
      return Promise.resolve(observationFailure('cancelled', 'read-only device observation was cancelled'));
    }
    const signal = options !== null && typeof options === 'object' ? (options.signal ?? null) : null;
    if (signal !== null && signal.aborted === true) {
      lastError = 'cancelled';
      invalidateSnapshot();
      return Promise.resolve(observationFailure('cancelled', 'read-only device observation was cancelled'));
    }
    // A commit needs an enumeration started after its staging fsync. Wait
    // for an older enumeration to finish, then request a new generation.
    if (inFlight !== null && options?.fresh === true) {
      return inFlight.then(() => refresh({ signal }));
    }
    if (inFlight !== null) return inFlight;
    const epoch = lifecycleEpoch;
    let wrapped;
    wrapped = doRefresh(signal, epoch).finally(() => {
      if (inFlight === wrapped) inFlight = null;
    });
    inFlight = wrapped;
    return wrapped;
  }

  function clearHotplug() {
    if (hotplugHandle !== null) {
      timerClearTimeout(hotplugHandle);
      hotplugHandle = null;
    }
  }

  async function start() {
    if (running) return { ok: true, alreadyRunning: true };
    stopped = false;
    running = true;
    const startEpoch = lifecycleEpoch;
    const initial = await refresh();
    if (running && !stopped && startEpoch === lifecycleEpoch && intervalHandle === null && Number.isFinite(rescanIntervalMs) && rescanIntervalMs > 0) {
      intervalHandle = unref(timerSetInterval(() => { void refresh(); }, rescanIntervalMs));
    }
    return initial;
  }

  function stop() {
    running = false;
    stopped = true;
    lifecycleEpoch += 1;
    if (intervalHandle !== null) {
      timerClearInterval(intervalHandle);
      intervalHandle = null;
    }
    clearHotplug();
    const controller = activeController;
    activeController = null;
    inFlight = null;
    invalidateSnapshot();
    if (controller !== null && controller.signal.aborted !== true) {
      controller.abort();
    }
  }

  function noteHotplug() {
    if (!running) return false;
    if (hotplugHandle !== null) return false;
    hotplugHandle = unref(timerSetTimeout(() => {
      hotplugHandle = null;
      void refresh();
    }, hotplugDebounceMs));
    return true;
  }

  function snapshot() {
    return current;
  }

  function isStale(at = now()) {
    if (current === null) return true;
    return Number.isFinite(at) && Number.isFinite(current.observedAt)
      && at - current.observedAt > current.staleAfterMs;
  }

  return Object.freeze({
    refresh,
    start,
    stop,
    noteHotplug,
    observeHotplug: noteHotplug,
    snapshot,
    isStale,
    stats: () => ({ generation, observedAt: current?.observedAt ?? null, running, rescans: rescanCount, lastError }),
    rescanIntervalMs,
    hotplugDebounceMs,
    staleAfterMs,
    enumerateTimeoutMs: resolvedTimeoutMs,
    registry,
  });
}

function registryFailureToMcp(result) {
  return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, typeof result?.message === 'string'
    ? result.message
    : 'bench registry read failed', {
    details: {
      reason: safeToken(result?.reason, 64) ?? 'registry-read-failed',
      registryCode: typeof result?.code === 'string' ? result.code : undefined,
    },
  });
}

function bindingOccupancyFor(bench, ownership) {
  if (ownership === null) return false;
  for (const binding of bench.bindings ?? []) {
    if (ownership.stableDeviceIds?.[binding.stableDeviceId] === 'other-project') return true;
  }
  if (ownership.targetIds?.[bench.targetId] === 'other-project') return true;
  return false;
}

/**
 * Read-only bench_list and bench_resolve service: project-scoped inventory over the latest observed snapshot
 * and the P2 registry. No session/event/claim/bind/identify side effects.
 */
export function createBenchListService({
  discovery = null,
  registry = null,
  audit = null,
  now = Date.now,
  auditMergeMs = BENCH_LIST_AUDIT_MERGE_MS,
} = {}) {
  if (discovery === null || typeof discovery !== 'object' || typeof discovery.refresh !== 'function') {
    throw new TypeError('bench list service requires a discovery service');
  }
  const auditWindows = new Map();
  const candidateHmacKey = randomBytes(32);

  function candidateIdFor(projectKey, key) {
    const digest = createHmac('sha256', candidateHmacKey)
      .update(`bench-candidate-v1\n${projectKey}\n${key}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    return `candidate-${digest}`;
  }

  function auditClientOf(client) {
    if (client !== null && typeof client === 'object') {
      return {
        kind: ['shell', 'mcp', 'cli'].includes(client.kind) ? client.kind : 'mcp',
        pid: Number.isInteger(client.pid) && client.pid >= 1 ? client.pid : process.pid,
        ...(typeof client.name === 'string' && client.name.trim() !== '' ? { name: client.name.trim() } : {}),
      };
    }
    return { kind: 'mcp', pid: process.pid };
  }

  function actorKeyOf(auditClient) {
    return auditClient.name !== undefined
      ? `${auditClient.kind}:name:${auditClient.name}`
      : `${auditClient.kind}:pid:${auditClient.pid}`;
  }

  function windowKeyOf(projectKey, auditClient) {
    return `${projectKey}\u0000${actorKeyOf(auditClient)}`;
  }

  async function attemptAudit(entry) {
    if (audit === null || typeof audit?.recordBestEffort !== 'function') return true;
    try {
      const returned = await audit.recordBestEffort(entry);
      return returned !== null && returned !== undefined && returned !== false;
    } catch {
      return false;
    }
  }

  async function recordRejectionAudit({ tool = 'bench_list', projectKey, auditClient, reason, code }) {
    if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
    await attemptAudit({
      client: auditClient,
      sessionId: tool,
      sessionType: 'bench',
      project: projectKey,
      action: tool === 'bench_resolve' ? BENCH_RESOLVE_AUDIT_ACTION : BENCH_LIST_AUDIT_ACTION,
      outcome: 'failed',
      ...(typeof code === 'string' && code.length > 0 ? { code } : {}),
      details: { event: 'rejected', reason: safeToken(reason, 64) ?? 'rejected' },
    });
  }

  function abortedFailure() {
    return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'bench observation was cancelled', {
      details: { reason: 'cancelled' },
    });
  }

  function raceWithSignal(promise, signal) {
    if (signal === null || signal === undefined || typeof signal.addEventListener !== 'function') {
      return Promise.resolve(promise);
    }
    if (signal.aborted === true) return Promise.resolve(abortedFailure());
    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(abortedFailure());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(promise).then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'read-only device observation failed', {
            details: { reason: 'enumeration-failed' },
          }));
        },
      );
    });
  }

  async function refreshWithSignal(signal) {
    if (signal !== null && signal !== undefined && signal.aborted === true) return abortedFailure();
    let pending;
    try {
      pending = discovery.refresh({ signal });
    } catch {
      return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'read-only device observation failed', {
        details: { reason: 'enumeration-failed' },
      });
    }
    return raceWithSignal(pending, signal);
  }

  async function recordSuccessfulAudit({
    projectKey, auditClient, at, snapshot, value,
  }) {
    if (audit === null || typeof audit?.recordBestEffort !== 'function') return;
    const signature = sha256Hex(JSON.stringify({
      generation: snapshot.generation,
      benches: value.benches.map((bench) => [bench.benchId, bench.status, bench.online, bench.occupied, bench.bindingRevision]),
      candidates: value.candidates.map((candidate) => [candidate.candidateId, candidate.status, candidate.available, candidate.reason]),
    })).slice(0, 16);
    const windowKey = windowKeyOf(projectKey, auditClient);
    const previous = auditWindows.get(windowKey);
    let event = null;
    if (previous === undefined) event = 'first';
    else if (previous.generation !== snapshot.generation || previous.signature !== signature) event = 'boundary';
    else if (Number.isFinite(previous.at) && at - previous.at >= auditMergeMs) event = 'refresh';
    if (event === null) return;
    const recorded = await attemptAudit({
      client: auditClient,
      sessionId: 'bench_list',
      sessionType: 'bench',
      project: projectKey,
      action: BENCH_LIST_AUDIT_ACTION,
      outcome: 'succeeded',
      details: {
        event,
        generation: snapshot.generation,
        benchCount: value.benches.length,
        candidateCount: value.candidates.length,
        reason: event,
      },
    });
    if (!recorded || auditWindows.get(windowKey) !== previous
        || (typeof discovery.snapshot === 'function' && discovery.snapshot()?.generation !== snapshot.generation)) return;
    auditWindows.delete(windowKey);
    auditWindows.set(windowKey, { generation: snapshot.generation, signature, at });
    while (auditWindows.size > BENCH_LIST_AUDIT_MAX_WINDOWS) {
      const oldest = auditWindows.keys().next().value;
      auditWindows.delete(oldest);
    }
  }

  async function readInventory(tool, {
    projectKey,
    args = {},
    scope = null,
    client = null,
    now: clock = null,
    signal = null,
  } = {}) {
    const resolving = tool === 'bench_resolve';
    const selectors = resolving ? parseBenchResolveArguments(args, projectKey) : null;
    if (selectors && !selectors.ok) return selectors;
    const rejectRead = (fields) => recordRejectionAudit({ tool, ...fields });
    const at = Number.isFinite(clock) ? clock : now();
    const auditClient = auditClientOf(client);
    if (typeof projectKey !== 'string' || mcpProjectKeyProblem(projectKey) !== null) {
      return failure('bench/scope-required', `projectKey is required for ${tool}`, { details: { reason: 'project-key-required' } });
    }
    if (scope !== null && scope !== undefined) {
      if (scope.level !== 'project' && scope.level !== 'global') {
        await rejectRead({
          projectKey, auditClient, reason: 'scope-required', code: 'bench/scope-required',
        });
        return failure('bench/scope-required', `${tool} requires a project scope`, { details: { reason: 'scope-required' } });
      }
      if (scope.level === 'project' && scope.projectKey !== projectKey) {
        await rejectRead({
          projectKey: scope.projectKey, auditClient, reason: 'scope-mismatch', code: 'session/scope-required',
        });
        return failure('session/scope-required', 'project does not match token scope', { details: { reason: 'scope-mismatch' } });
      }
    }
    if (signal !== null && signal !== undefined && signal.aborted === true) {
      await rejectRead({
        projectKey,
        auditClient,
        reason: 'cancelled',
        code: BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
      });
      return abortedFailure();
    }
    if (registry === null || typeof registry !== 'object' || typeof registry.list !== 'function') {
      await rejectRead({
        projectKey,
        auditClient,
        reason: 'registry-unavailable',
        code: BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
      });
      return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'bench registry is unavailable', {
        details: { reason: 'registry-unavailable' },
      });
    }
    let snapshot = typeof discovery.snapshot === 'function' ? discovery.snapshot() : null;
    const stale = snapshot !== null && snapshot !== undefined && typeof discovery.isStale === 'function'
      ? discovery.isStale(at) === true
      : false;
    if (snapshot === null || snapshot === undefined || stale) {
      const refreshed = await refreshWithSignal(signal);
      if (refreshed?.ok !== true) {
        const reason = safeToken(refreshed?.error?.details?.reason, 64) ?? 'discovery-unavailable';
        await rejectRead({
          projectKey,
          auditClient,
          reason,
          code: BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
        });
        return refreshed;
      }
      snapshot = refreshed.snapshot;
      if (snapshot === null || snapshot === undefined) {
        await rejectRead({
          projectKey,
          auditClient,
          reason: 'discovery-unavailable',
          code: BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
        });
        return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'bench discovery snapshot is unavailable', {
          details: { reason: 'discovery-unavailable' },
        });
      }
    }
    const { groups, unverified } = snapshotForService(snapshot);
    let listed;
    try {
      listed = await registry.list(projectKey);
    } catch {
      listed = null;
    }
    if (listed === null || typeof listed !== 'object' || listed.ok !== true) {
      const mapped = registryFailureToMcp(listed);
      await rejectRead({
        projectKey,
        auditClient,
        reason: mapped.error?.details?.reason ?? 'registry-read-failed',
        code: mapped.error?.code ?? BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
      });
      return mapped;
    }
    const benchesRecords = Array.isArray(listed.benches) ? listed.benches : [];
    const includeBindings = !resolving && args != null && Object.hasOwn(args, 'includeBindings')
      && args.includeBindings === true;
    const slots = includeBindings ? benchesRecords.map((bench) => persistedSlots(bench, projectKey)) : null;
    if (includeBindings && (!Array.isArray(listed.benches) || slots.includes(null))) {
      const code = BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE;
      await rejectRead({ projectKey, auditClient, reason: 'registry-read-failed', code });
      return failure(code, 'Invalid registry result', { details: { reason: 'registry-read-failed' } });
    }
    const boundStableIds = new Set();
    for (const bench of benchesRecords) {
      for (const binding of bench.bindings ?? []) boundStableIds.add(binding.stableDeviceId);
    }
    const allStableIds = new Set([...groups.keys()]);
    for (const record of unverified) {
      if (record.stableDeviceId !== null) allStableIds.add(record.stableDeviceId);
    }
    let ownership = null;
    if (typeof registry.ownershipQuery === 'function' && allStableIds.size > 0) {
      let query;
      try {
        query = await registry.ownershipQuery(projectKey, {
          stableDeviceIds: [...allStableIds],
          targetIds: benchesRecords.map((bench) => bench.targetId),
        });
      } catch {
        query = null;
      }
      if (query === null || typeof query !== 'object' || query.ok !== true) {
        const mapped = registryFailureToMcp(query);
        await rejectRead({
          projectKey,
          auditClient,
          reason: mapped.error?.details?.reason ?? 'registry-read-failed',
          code: mapped.error?.code ?? BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE,
        });
        return mapped;
      }
      ownership = query;
    }
    const groupForStableId = new Map();
    for (const [stableDeviceId, group] of groups) groupForStableId.set(stableDeviceId, group);

    const benchEntries = [];
    for (const [index, bench] of benchesRecords.entries()) {
      const entry = benchEntry(bench, groupForStableId);
      if (includeBindings) entry.bindings = slots[index];
      if (bindingOccupancyFor(bench, ownership)) {
        entry.available = false;
        entry.reason = 'other-project-occupied';
        entry.status = DISCOVERY_STATUSES.OCCUPIED;
        entry.occupied = true;
        for (const channel of CHANNEL_KEYS) {
          if (entry.channels[channel]?.available === true || entry.channels[channel]?.status === 'online') {
            entry.channels[channel] = unavailableCard(channel, {
              bound: true,
              identityStatus: 'bound',
              bindable: channel !== 'debug' && channel !== 'rtt',
              liveState: 'occupied',
              status: 'unverified',
              reason: 'other-project-occupied',
              preconditions: ['release-occupancy'],
              occupied: true,
              occupiedReason: 'other-project-occupied',
            });
          }
        }
      }
      benchEntries.push(entry);
    }

    if (resolving) {
      // Registry and ownership reads can yield while hotplug replaces the snapshot.
      let result;
      if (signal?.aborted) {
        result = abortedFailure();
      } else if (discovery.isStale?.(at) || discovery.isStale?.() || (typeof discovery.snapshot === 'function'
        && discovery.snapshot()?.generation !== snapshot.generation)) {
        result = failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'Observation changed during resolution', {
          details: { reason: 'stale-observation' },
        });
      } else if (!Array.isArray(listed.benches) || benchesRecords.some((record) => record.projectKey !== projectKey)) {
        result = failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'Invalid registry result', {
          details: { reason: 'registry-read-failed' },
        });
      } else {
        result = resolveBoundBench(benchEntries, benchesRecords, selectors.value);
      }
      if (!result.ok) {
        await rejectRead({ projectKey, auditClient, reason: result.error.details.reason, code: result.error.code });
      } else {
        await attemptAudit({
          client: auditClient, sessionId: tool, sessionType: 'bench', project: projectKey,
          action: BENCH_RESOLVE_AUDIT_ACTION, outcome: 'succeeded',
          details: { event: 'resolved', generation: snapshot.generation },
        });
      }
      return result;
    }

    const candidateEntries = [];
    for (const [stableDeviceId, group] of groups) {
      if (boundStableIds.has(stableDeviceId)) continue;
      const record = mergeRecordsForChannel(group.records, group.records[0].channel) ?? group.records[0];
      const mergedRecord = {
        ...record,
        candidateId: candidateIdFor(projectKey, `stable\n${stableDeviceId}`),
        stableDeviceId,
        identitySource: group.records[0].identitySource,
        identityVerified: true,
        identityReason: null,
        channel: group.records[0].channel,
        role: group.records[0].role,
        candidateSource: null,
      };
      const ownershipStatus = ownership?.stableDeviceIds?.[stableDeviceId] ?? 'free';
      candidateEntries.push(candidateEntry(mergedRecord, group, ownershipStatus));
    }
    for (const record of unverified) {
      const ownershipStatus = record.stableDeviceId === null
        ? 'free'
        : (ownership?.stableDeviceIds?.[record.stableDeviceId] ?? 'free');
      if (record.stableDeviceId !== null && boundStableIds.has(record.stableDeviceId)) continue;
      const scopedKey = record.stableDeviceId !== null
        ? `stable\n${record.stableDeviceId}`
        : `observed\n${record.candidateId}`;
      const scopedRecord = {
        ...record,
        candidateId: candidateIdFor(projectKey, scopedKey),
      };
      candidateEntries.push(candidateEntry(scopedRecord, null, ownershipStatus));
    }
    candidateEntries.sort((left, right) => String(left.candidateId).localeCompare(String(right.candidateId)));
    benchEntries.sort((left, right) => String(left.benchId).localeCompare(String(right.benchId)));
    if (includeBindings) {
      // SSH cards mirror their identity both directly and in a nested object.
      for (const entry of [...benchEntries, ...candidateEntries]) {
        const ssh = entry.channels.ssh;
        for (const field of ['identity', 'hostRef', 'hostKeyFingerprint', 'stableDeviceId', 'credentialRef']) {
          delete ssh[field];
        }
        if (entry.role === 'ssh') delete entry.stableDeviceId;
      }
    }

    const value = {
      projectKey,
      observation: {
        generation: snapshot.generation,
        observedAt: snapshot.observedAt,
        stale: typeof discovery.isStale === 'function' ? discovery.isStale(at) === true : false,
      },
      benches: benchEntries,
      candidates: candidateEntries,
      counts: {
        benches: benchEntries.length,
        candidates: candidateEntries.length,
        availableCandidates: candidateEntries.filter((entry) => entry.available === true).length,
        unavailableCandidates: candidateEntries.filter((entry) => entry.available !== true).length,
      },
    };

    await recordSuccessfulAudit({
      projectKey, auditClient, at, snapshot, value,
    });
    return { ok: true, value };
  }

  const service = {
    list: (request) => readInventory('bench_list', request),
    async resolve(request) {
      try {
        return await readInventory('bench_resolve', request);
      } catch {
        return failure(BENCH_MCP_ERROR_CODES.DISCOVERY_UNAVAILABLE, 'bench resolution failed', {
          details: { reason: 'discovery-unavailable' },
        });
      }
    },
    start: () => (typeof discovery.start === 'function' ? discovery.start() : discovery.refresh()),
    stop: () => (typeof discovery.stop === 'function' ? discovery.stop() : undefined),
    refresh: (options) => discovery.refresh(options),
    snapshot: () => discovery.snapshot(),
    discovery,
  };
  Object.defineProperty(service, BENCH_REJECTION_AUDIT_SYMBOL, {
    enumerable: false,
    value: async ({ tool, projectKey, client = null, reason, code }) => {
      if (audit === null || typeof audit?.recordBestEffort !== 'function') return false;
      await recordRejectionAudit({
        tool, projectKey,
        auditClient: auditClientOf(client),
        reason,
        code,
      });
      return true;
    },
  });
  return Object.freeze(service);
}

/** Consistency helper (tests): a bench/card model value is valid when channelCardProblem is null. */
export function benchChannelCardValid(card) {
  return channelCardProblem(card) === null;
}

export { CHANNEL_CARD_STATUSES };
