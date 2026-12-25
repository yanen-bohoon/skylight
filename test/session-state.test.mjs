import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHANNEL_INTERNAL_STATES,
  CHANNEL_REACHABILITY,
  CHANNEL_ROLES,
  CHANNEL_STATES,
  DEV_SESSION_STATES,
  INTERFACE_PRESENCES,
  boundCredentialVerdict,
  cancelOperationVerdict,
  channelAxesOf,
  channelStateOf,
  checkDevSessionTransition,
  checkTransition,
  closingState,
  devSessionStateAfterChannel,
  devSessionStateProblem,
  eventGenerationGate,
  generationVerdict,
  interfacePresenceOf,
  isDevSessionTransitionAllowed,
  isStaleGeneration,
  isTransitionAllowed,
  migrationVerdict,
  reachabilityOf,
  recheckOperationAtLock,
  transition,
} from '../host/session-state.js';
import {
  DevSessionIndex,
  ENDPOINT_KINDS,
  channelShapeProblem,
} from '../host/devsession-contract.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const hostSource = (name) => readFileSync(path.join(ROOT, 'host', name), 'utf8');

/* ───────────────────────── 1. 旧合并映射已删除（可执行守卫） ───────────────────────── */

test('G2 guard: old 5-state / 4-presence merged mapping is deleted, not aliased', () => {
  const source = hostSource('session-state.js');
  const bannedDeclarations = [
    /export\s+const\s+PUBLIC_STATES\b/,
    /export\s+const\s+PRESENCES\b/,
    /export\s+const\s+INTERNAL_STATES\b/,
    /\bconst\s+STATE_TABLE\b/,
    /export\s+(?:const|function)\s+publicStateOf\b/,
    /export\s+(?:const|function)\s+presenceOf\b/,
    /\bLEGAL_EDGES\b(?!\s*=\s*Object\.freeze\(\{\s*null)/,
  ];
  for (const pattern of bannedDeclarations) {
    assert.equal(pattern.test(source), false, `old merged mapping must stay deleted: ${pattern}`);
  }
  // 旧 mapping 的 import 面是第二个入口；别的 host 模块不得再 import 旧名字。
  const hostFiles = readdirSync(path.join(ROOT, 'host')).filter((name) => name.endsWith('.js'));
  const offenders = [];
  for (const file of hostFiles) {
    const text = hostSource(file);
    if (/import\s*\{[^}]*\b(publicStateOf|presenceOf|PUBLIC_STATES|PRESENCES|INTERNAL_STATES)\b[^}]*\}\s*from\s*['"]\.\/session-state\.js['"]/.test(text)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, [], 'no host module may import the deleted merged mapping');
});

test('G2 guard: state axes are defined once and roles are independent', () => {
  assert.deepEqual(CHANNEL_ROLES, ['serial', 'ssh', 'debug', 'flash', 'observe']);
  assert.deepEqual(CHANNEL_STATES, ['opening', 'open', 'suspended', 'isolated', 'closing', 'closed', 'error']);
  assert.deepEqual(CHANNEL_REACHABILITY, ['online', 'offline', 'ambiguous', 'unknown']);
  assert.deepEqual(INTERFACE_PRESENCES, ['online', 'offline', 'ambiguous', 'suspended', 'unknown']);
  for (const role of ['serial', 'ssh', 'debug', 'flash']) {
    assert.ok(CHANNEL_INTERNAL_STATES[role].length > 0, `${role} has its own internal axis`);
  }
  assert.throws(() => channelAxesOf('serial', 'not-a-state'), /unknown internal state/);
  assert.throws(() => channelAxesOf('unknown-role', 'connected'), /unknown channel role/);
});

/* ───────────────────── 2. serial / SSH / debug / flash 各自独立状态轴 ───────────────────── */

test('G2 axes: serial axis separates channel state, reachability and interface presence', () => {
  assert.deepEqual(channelAxesOf('serial', 'connected'), {
    state: 'open', reachability: 'online', interfacePresence: 'online',
  });
  assert.deepEqual(channelAxesOf('serial', 'reconnecting'), {
    state: 'open', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.deepEqual(channelAxesOf('serial', 'waiting-device'), {
    state: 'open', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.deepEqual(channelAxesOf('serial', 'ambiguous'), {
    state: 'open', reachability: 'ambiguous', interfacePresence: 'ambiguous',
  });
  for (const internal of ['flashing', 'resuming']) {
    assert.deepEqual(channelAxesOf('serial', internal), {
      state: 'suspended', reachability: 'unknown', interfacePresence: 'suspended',
    }, `${internal} never pretends to be open/online`);
  }
  assert.deepEqual(channelAxesOf('serial', 'error'), {
    state: 'error', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.deepEqual(channelAxesOf('serial', 'disconnected'), {
    state: 'closed', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.equal(channelStateOf('serial', 'connected'), 'open');
  assert.equal(reachabilityOf('serial', 'reconnecting'), 'offline');
  assert.equal(interfacePresenceOf('serial', 'flashing'), 'suspended');
});

test('G2 axes: SSH axis is independent of serial and still exposes opening/error/closed', () => {
  assert.deepEqual(channelAxesOf('ssh', 'connecting'), {
    state: 'opening', reachability: 'unknown', interfacePresence: 'online',
  });
  assert.deepEqual(channelAxesOf('ssh', 'connected'), {
    state: 'open', reachability: 'online', interfacePresence: 'online',
  });
  assert.deepEqual(channelAxesOf('ssh', 'error'), {
    state: 'error', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.deepEqual(channelAxesOf('ssh', 'disconnected'), {
    state: 'closed', reachability: 'offline', interfacePresence: 'offline',
  });
  // SSH 挂起/烧录/调试不会出现在 SSH 轴上；未知内部状态必须报错而不是借用串口表。
  assert.throws(() => channelAxesOf('ssh', 'flashing'), /unknown internal state/);
  assert.throws(() => channelAxesOf('ssh', 'waiting-device'), /unknown internal state/);
});

test('G2 axes: debug isolated stays on the debug channel and never propagates to DevSession.state', () => {
  assert.deepEqual(channelAxesOf('debug', 'open'), {
    state: 'open', reachability: 'online', interfacePresence: 'online',
  });
  assert.deepEqual(channelAxesOf('debug', 'isolated'), {
    state: 'isolated', reachability: 'unknown', interfacePresence: 'unknown',
  });
  assert.equal(channelStateOf('debug', 'isolated'), 'isolated');

  // DevSession 只有 opening/active/closing/closed，isolated 与 error 都不是生命周期状态。
  assert.deepEqual(DEV_SESSION_STATES, ['opening', 'active', 'closing', 'closed']);
  assert.match(devSessionStateProblem('isolated'), /debug Channel/);
  assert.match(devSessionStateProblem('error'), /Channel\.state/);
  assert.equal(devSessionStateProblem('active'), null);
  const effect = devSessionStateAfterChannel('debug', 'isolated', 'active');
  assert.equal(effect.state, 'active');
  assert.equal(effect.changed, false);
  assert.equal(effect.propagate, false);
  assert.equal(effect.reason, 'debug-isolated-stays-on-channel');
  // 其它通道失败也不能把 DevSession 改写成 error/closed。
  for (const [role, state] of [['serial', 'error'], ['ssh', 'closed'], ['flash', 'failed']]) {
    const unchanged = devSessionStateAfterChannel(role, state, 'active');
    assert.equal(unchanged.state, 'active');
    assert.equal(unchanged.propagate, false);
  }
});

test('G2 axes: flash result is an Operation/FlashRecord concern, not open/online success', () => {
  assert.deepEqual(channelAxesOf('flash', 'executing'), {
    state: 'open', reachability: 'online', interfacePresence: 'suspended',
  });
  assert.deepEqual(channelAxesOf('flash', 'succeeded'), {
    state: 'closed', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.deepEqual(channelAxesOf('flash', 'failed'), {
    state: 'error', reachability: 'offline', interfacePresence: 'offline',
  });
  assert.deepEqual(channelAxesOf('flash', 'unknown'), {
    state: 'closed', reachability: 'unknown', interfacePresence: 'unknown',
  });
  assert.equal(ENDPOINT_KINDS.includes('ssh'), true);
  assert.equal(ENDPOINT_KINDS.includes('flash'), true);
  assert.equal(ENDPOINT_KINDS.includes('serial'), true);
  assert.equal(ENDPOINT_KINDS.includes('probe'), true);
});

test('G2 axes: reverse projection derivation is deleted (new axes come from channelAxesOf only)', () => {
  const source = hostSource('session-state.js');
  const deviceService = hostSource('device-service.js');
  assert.equal(/export\s+function\s+projectionAxesOf\b/.test(source), false);
  assert.equal(/projectionAxesOf/.test(deviceService), false, 'device-service must consume new axes directly');
  assert.match(deviceService, /CHANNEL_REACHABILITY/);
  assert.match(deviceService, /INTERFACE_PRESENCES/);
});

/* ─────────────────────────── 3. 生命周期与 Channel 终态 ─────────────────────────── */

test('G2 lifecycle: DevSession transitions never accept isolated/error and closed is terminal', () => {
  assert.equal(isDevSessionTransitionAllowed(null, 'opening'), true);
  assert.equal(isDevSessionTransitionAllowed('opening', 'active'), true);
  assert.equal(isDevSessionTransitionAllowed('active', 'closing'), true);
  assert.equal(isDevSessionTransitionAllowed('closing', 'closed'), true);
  assert.equal(isDevSessionTransitionAllowed('active', 'opening'), false);
  assert.equal(isDevSessionTransitionAllowed('closed', 'opening'), false);
  assert.equal(isDevSessionTransitionAllowed('closed', 'active'), false);
  assert.equal(isDevSessionTransitionAllowed('opening', 'isolated'), false);
  assert.equal(isDevSessionTransitionAllowed('opening', 'error'), false);
  assert.deepEqual(checkDevSessionTransition('closed', 'active'), { ok: false, code: 'session/closed' });
  assert.deepEqual(checkDevSessionTransition('active', 'opening'), { ok: false, code: 'session/validation-failed' });
});

test('G2 channel: legal edges include suspended/isolated; closed cannot revive', () => {
  for (const from of ['opening', 'open']) {
    assert.equal(isTransitionAllowed(from, 'closing'), true, `${from} -> closing`);
  }
  assert.equal(isTransitionAllowed('open', 'suspended'), true);
  assert.equal(isTransitionAllowed('suspended', 'open'), true);
  assert.equal(isTransitionAllowed('suspended', 'closing'), true);
  assert.equal(isTransitionAllowed('open', 'isolated'), true);
  assert.equal(isTransitionAllowed('isolated', 'open'), false, 'isolated requires a new generation, not a state edge');
  assert.equal(isTransitionAllowed('closed', 'open'), false);
  assert.equal(checkTransition('closed', 'open').code, 'session/not-found');
  assert.equal(checkTransition('open', 'closed').code, 'session/validation-failed');
  assert.equal(closingState('closed'), null);
  assert.equal(closingState('suspended'), 'closing');
  assert.throws(() => transition('closed', 'opening'), (error) => error.code === 'session/not-found');
  // isolated 只允许 debug role。
  const debugChannel = {
    channelId: 'ch-debug', devSessionId: 'ds-1', role: 'debug',
    endpoint: { endpointId: 'ep-debug', kind: 'probe', locator: 'ST-Link #1', generation: 1, binding: 'confirmed' },
    generation: 1, state: 'isolated', reachability: 'unknown', capabilities: [], lease: null,
  };
  assert.equal(channelShapeProblem(debugChannel), null);
  assert.match(channelShapeProblem({ ...debugChannel, role: 'serial', channelId: 'ch-serial' }), /isolated is only allowed for role 'debug'/);
});

/* ─────────────────────────── 4. generation 隔离与过期事件 ─────────────────────────── */

test('G2 generation: stale events are archived, future events are protocol errors', () => {
  assert.deepEqual(generationVerdict(2, 2), { ok: true, reason: null, stale: false });
  assert.deepEqual(generationVerdict(2, 1), { ok: false, reason: 'stale-generation', stale: true });
  assert.deepEqual(generationVerdict(2, 3), { ok: false, reason: 'future-generation', stale: false });
  assert.equal(generationVerdict(2, -1).reason, 'invalid-generation');

  assert.equal(isStaleGeneration(4, 3), true);
  assert.equal(isStaleGeneration(4, 4), false);
  assert.equal(isStaleGeneration(4, 5), false);

  assert.deepEqual(eventGenerationGate(4, 3), {
    accept: false, stale: true, protocolError: false,
    disposition: 'archive', code: null, reason: 'stale-generation',
  });
  assert.deepEqual(eventGenerationGate(4, 5), {
    accept: false, stale: false, protocolError: true,
    disposition: 'protocol-error', code: 'session/validation-failed', reason: 'future-generation',
  });
  assert.deepEqual(eventGenerationGate(4, 4), {
    accept: true, stale: false, protocolError: false,
    disposition: 'accept', code: null, reason: null,
  });
  assert.equal(eventGenerationGate(4, '4').protocolError, true);
});

test('G2 generation: DevSessionIndex keeps per-channel generation and rejects closed revival', () => {
  const index = new DevSessionIndex();
  assert.equal(index.registerDevSession({
    devSessionId: 'ds-a', projectKey: 'project-a', targetDeviceId: 'board-a', generation: 1, state: 'opening',
  }).ok, true);
  assert.equal(index.registerChannel({
    channelId: 'ds-a:serial', devSessionId: 'ds-a', projectKey: 'project-a', role: 'serial', generation: 1,
  }).ok, true);
  assert.equal(index.registerChannel({
    channelId: 'ds-a:ssh', devSessionId: 'ds-a', projectKey: 'project-a', role: 'ssh', generation: 5,
  }).ok, true);

  // 每个 Channel 独立 generation：serial 推进不影响 ssh。
  assert.equal(index.advanceChannel('ds-a:serial', 2).ok, true);
  assert.equal(index.channelGenerationVerdict('ds-a:serial', 1).stale, true);
  assert.equal(index.channelGenerationVerdict('ds-a:serial', 2).ok, true);
  assert.equal(index.channelGenerationVerdict('ds-a:serial', 3).reason, 'future-generation');
  assert.equal(index.channelGenerationVerdict('ds-a:ssh', 5).ok, true);
  assert.equal(index.advanceChannel('ds-a:serial', 2).ok, false, 'advance must strictly increase');

  // 同一 targetDevice 的新 generation 仍属同一 DevSession；不同 targetDevice 不得自动合并。
  assert.equal(index.transitionDevSession('ds-a', { state: 'active', generation: 2 }).ok, true);
  const rebind = index.transitionDevSession('ds-a', { targetDeviceId: 'board-b' });
  assert.equal(rebind.ok, false);
  assert.equal(rebind.code, 'session/ambiguous');
  assert.equal(index.devSession('ds-a').targetDeviceId, 'board-a');

  assert.equal(index.transitionDevSession('ds-a', { state: 'closed' }).ok, true);
  assert.equal(index.transitionDevSession('ds-a', { state: 'active' }).code, 'session/closed');
  assert.equal(index.transitionDevSession('ds-a', { state: 'opening' }).code, 'session/closed');
  assert.equal(index.transitionDevSession('ds-a', { generation: 1 }).ok, false, 'generation stays monotonic');
});

test('G2 generation: migration verdict keeps same target on new generation and marks cross-target ambiguous', () => {
  const current = { devSessionId: 'ds-a', targetDeviceId: 'board-a', generation: 1 };
  const same = migrationVerdict({ current, incomingTargetDeviceId: 'board-a', incomingGeneration: 2 });
  assert.equal(same.action, 'same-session-new-generation');
  assert.equal(same.sameDevSession, true);
  assert.equal(same.merge, true);
  assert.equal(same.generation, 2);

  const stale = migrationVerdict({ current, incomingTargetDeviceId: 'board-a', incomingGeneration: 1 });
  assert.equal(stale.action, 'same-session');

  const drop = migrationVerdict({
    current: { ...current, generation: 3 }, incomingTargetDeviceId: 'board-a', incomingGeneration: 2,
  });
  assert.equal(drop.action, 'drop-stale');
  assert.equal(drop.merge, false);

  const other = migrationVerdict({ current, incomingTargetDeviceId: 'board-b', incomingGeneration: 2 });
  assert.equal(other.action, 'ambiguous');
  assert.equal(other.merge, false);
  assert.equal(other.autoMerge, false);
  assert.equal(other.code, 'session/ambiguous');
  assert.equal(other.requireHumanConfirmation, true);

  const unbound = migrationVerdict({
    current: { ...current, targetDeviceId: null }, incomingTargetDeviceId: 'board-a', incomingGeneration: 2,
  });
  assert.equal(unbound.action, 'bind-confirmed-target');
  assert.equal(unbound.sameDevSession, true);

  const unknown = migrationVerdict({
    current: { ...current, targetDeviceId: null }, incomingTargetDeviceId: null, incomingGeneration: 2,
  });
  assert.equal(unknown.action, 'ambiguous');
  assert.equal(unknown.merge, false);
});

/* ─────────────────────────── 5. 锁内重验与取消边界 ─────────────────────────── */

test('G2 operation: lock-time recheck rejects target/channel/generation/plan mismatches without retry', () => {
  const planned = {
    targetDeviceId: 'board-a', channelId: 'ch-serial', generation: 4, planDigest: 'plan-sha-1',
  };
  assert.deepEqual(recheckOperationAtLock({ planned, current: { ...planned }, phase: 'preflight' }), {
    ok: true, code: null, reason: null, retryable: false, autoRetry: false, next: null,
  });

  const target = recheckOperationAtLock({
    planned, current: { ...planned, targetDeviceId: 'board-b' }, phase: 'preflight',
  });
  assert.equal(target.ok, false);
  assert.equal(target.code, 'device/stale');
  assert.equal(target.reason, 'target-mismatch');
  assert.equal(target.retryable, false);
  assert.equal(target.autoRetry, false);

  const channel = recheckOperationAtLock({
    planned, current: { ...planned, channelId: 'ch-ssh' }, phase: 'acquiring',
  });
  assert.equal(channel.code, 'stale_session');
  assert.equal(channel.reason, 'channel-mismatch');

  const generation = recheckOperationAtLock({
    planned, current: { ...planned, generation: 5 }, phase: 'acquiring',
  });
  assert.equal(generation.code, 'stale_session');
  assert.equal(generation.reason, 'generation-mismatch');

  const digest = recheckOperationAtLock({
    planned, current: { ...planned, planDigest: 'plan-sha-2' }, phase: 'preflight',
  });
  assert.equal(digest.code, 'stale_session');
  assert.equal(digest.reason, 'plan-digest-mismatch');

  for (const missing of [
    { ...planned, planDigest: undefined },
    { ...planned, planDigest: '' },
    { ...planned, planDigest: null },
  ]) {
    const missingPlanned = recheckOperationAtLock({
      planned: missing, current: { ...missing }, phase: 'preflight',
    });
    assert.equal(missingPlanned.ok, false, 'missing planDigest cannot pass');
    assert.equal(missingPlanned.code, 'stale_session');
    assert.equal(missingPlanned.reason, 'missing-plan-digest');
    assert.equal(missingPlanned.autoRetry, false);
  }
  const missingCurrent = recheckOperationAtLock({
    planned, current: { ...planned, planDigest: '' }, phase: 'preflight',
  });
  assert.equal(missingCurrent.ok, false);
  assert.equal(missingCurrent.code, 'stale_session');

  // 已开始/可能已有硬件副作用：失配只能落 outcome_unknown，不许改写成功或重放。
  for (const phase of ['executing', 'observing', 'releasing']) {
    const afterStart = recheckOperationAtLock({
      planned, current: { ...planned, generation: 5 }, phase,
    });
    assert.equal(afterStart.ok, false);
    assert.equal(afterStart.code, 'outcome_unknown', phase);
    assert.equal(afterStart.autoRetry, false);
    assert.match(afterStart.next, /do not auto-replay/);
  }
});

test('G2 cancel: cancellation only stops waiting or at a safe point; never releases lease or force-closes', () => {
  const waiting = cancelOperationVerdict({ phase: 'planned', outcomeKnown: true });
  assert.equal(waiting.action, 'stop-waiting');
  assert.equal(waiting.outcome, 'cancelled');
  assert.equal(waiting.releaseHardwareLease, false);
  assert.equal(waiting.forceClose, false);
  assert.equal(waiting.autoReplay, false);

  const finish = cancelOperationVerdict({ phase: 'executing', cancelPolicy: 'finish', outcomeKnown: true });
  assert.equal(finish.action, 'request-safe-stop');
  assert.equal(finish.releaseHardwareLease, false);
  assert.equal(finish.forceClose, false);
  assert.equal(finish.autoReplay, false);
  assert.equal(finish.reason, 'finish-policy-safe-point');

  const unknown = cancelOperationVerdict({ phase: 'executing', cancelPolicy: 'abortable', outcomeKnown: false });
  assert.equal(unknown.outcome, 'unknown');
  assert.equal(unknown.autoReplay, false);
  assert.equal(unknown.releaseHardwareLease, false);
  assert.equal(unknown.forceClose, false);
  assert.equal(unknown.reason, 'outcome-not-determinable');

  const terminal = cancelOperationVerdict({ phase: 'succeeded' });
  assert.equal(terminal.action, 'already-terminal');
  assert.equal(terminal.outcome, 'succeeded');
  assert.equal(terminal.autoReplay, false);

  for (const phase of ['planned', 'preflight', 'acquiring', 'executing', 'observing', 'releasing']) {
    for (const cancelPolicy of ['abortable', 'finish']) {
      for (const outcomeKnown of [true, false]) {
        const verdict = cancelOperationVerdict({ phase, cancelPolicy, outcomeKnown });
        assert.equal(verdict.releaseHardwareLease, false, `${phase}/${cancelPolicy}: lease never released by timeout/cancel`);
        assert.equal(verdict.forceClose, false, `${phase}/${cancelPolicy}: no mid-flight force close`);
        assert.equal(verdict.autoReplay, false, `${phase}/${cancelPolicy}: never auto-replay`);
        if (!outcomeKnown && ['executing', 'observing', 'releasing'].includes(phase)) {
          assert.equal(verdict.outcome, 'unknown', `${phase}: undeterminable outcome must be unknown`);
        }
      }
    }
  }
});


test('G2 reconnect: generation-bound leases/tokens/grants are invalidated by a new generation', () => {
  const current = boundCredentialVerdict({ boundGeneration: 4, currentGeneration: 4, kind: 'lease' });
  assert.equal(current.ok, true);
  assert.equal(current.valid, true);
  assert.equal(current.invalidated, false);
  for (const [kind, bound] of [['lease', 3], ['token', 2], ['grant', 1]]) {
    const stale = boundCredentialVerdict({ boundGeneration: bound, currentGeneration: 4, kind });
    assert.equal(stale.ok, false);
    assert.equal(stale.valid, false);
    assert.equal(stale.invalidated, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.reason, 'stale-generation');
    assert.equal(stale.retryable, false);
    assert.equal(stale.kind, kind);
  }
  const future = boundCredentialVerdict({ boundGeneration: 5, currentGeneration: 4, kind: 'token' });
  assert.equal(future.ok, false);
  assert.equal(future.invalidated, true);
  assert.equal(future.stale, false);
  assert.equal(future.retryable, false);
  assert.equal(boundCredentialVerdict({ boundGeneration: '4', currentGeneration: 4 }).ok, false);
});
