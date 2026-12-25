import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DeviceEvidenceService,
  deriveTimelineCycles,
} from '../host/device-evidence.js';

const PROJECT = 'project-g2';
const STABLE = 'PNP-G2-DEVICE';
const T0 = 1_760_000_100_000;

class FakeSessionEvents {
  handlers = new Map();
  onSessionOpened(fn) { this.handlers.set('opened', fn); return () => this.handlers.delete('opened'); }
  onSessionPresence(fn) { this.handlers.set('presence', fn); return () => this.handlers.delete('presence'); }
  onSessionEnd(fn) { this.handlers.set('end', fn); return () => this.handlers.delete('end'); }
  onLine(fn) { this.handlers.set('line', fn); return () => this.handlers.delete('line'); }
  onSessionGap(fn) { this.handlers.set('gap', fn); return () => this.handlers.delete('gap'); }
  emit(name, event) { this.handlers.get(name)?.(event); }
}

function makeHarness() {
  const events = [];
  const timeline = {
    appendBestEffort(projectKey, deviceId, input) {
      const event = {
        seq: events.length + 1,
        at: input.at ?? new Date(T0 + events.length).toISOString(),
        projectKey,
        deviceId,
        ...input,
      };
      events.push(event);
      return { ok: true, event };
    },
    async flush() {},
  };
  const sessions = new FakeSessionEvents();
  const evidence = new DeviceEvidenceService({ timeline, sessions, now: () => T0 });
  const base = {
    projectKey: PROJECT,
    stableId: STABLE,
    path: 'COM7',
    at: T0,
  };
  return { events, sessions, evidence, base };
}

test('G2 evidence: stale-generation online/offline/line/close never writes current projection or timeline', () => {
  const { events, sessions, base } = makeHarness();

  sessions.emit('opened', { ...base, sessionId: 's1', generation: 2, presence: 'online', state: 'open' });
  assert.deepEqual(events.map((event) => event.kind), ['online']);
  const epochAfterOnline = events[0].bootEpoch;
  assert.ok(Number.isInteger(epochAfterOnline));

  // 旧代次（generation 1 < 2）迟到：offline / 日志行 / close 全部丢弃。
  sessions.emit('presence', { ...base, sessionId: 's1', generation: 1, presence: 'offline', reason: 'stale-offline' });
  sessions.emit('line', {
    ...base,
    sessionId: 's1',
    generation: 1,
    line: { text: 'ESP-ROM:esp32s3-20210327', source: 'device' },
  });
  sessions.emit('end', { ...base, sessionId: 's1', generation: 1, reason: 'session-closed' });
  assert.deepEqual(events.map((event) => event.kind), ['online'], 'stale generation writes nothing');

  // 当前代次的日志行仍进入当前 epoch。
  sessions.emit('line', {
    ...base,
    sessionId: 's1',
    generation: 2,
    line: { text: 'ESP-ROM:esp32s3-20210327', source: 'device' },
  });
  assert.deepEqual(events.map((event) => event.kind), ['online', 'boot']);
  assert.equal(events[1].sessionId, 's1');
  assert.equal(events[1].bootEpoch, epochAfterOnline);

  // 同一 DevSession 的新 generation（2 -> 3）推进新 epoch；旧代次 2 的迟到 close/line 不得标新代次。
  sessions.emit('presence', {
    ...base, sessionId: 's1', generation: 3, presence: 'online', state: 'open',
  });
  const online3 = events.filter((event) => event.kind === 'online').at(-1);
  assert.ok(online3.bootEpoch > epochAfterOnline, 'new generation starts a new boot epoch');
  sessions.emit('end', { ...base, sessionId: 's1', generation: 2 });
  sessions.emit('line', {
    ...base,
    sessionId: 's1',
    generation: 2,
    line: { text: 'wakeup from deep sleep', source: 'device' },
  });
  assert.equal(events.some((event) => event.kind === 'session-closed'), false, 'stale close cannot close new generation');
  assert.equal(events.some((event) => event.kind === 'wake-boot'), false, 'stale line cannot write new epoch');

  // 当前代次 3 的 close 才形成观测边界（reason:'session-closed'），且不伪造 offline/深睡。
  sessions.emit('end', { ...base, sessionId: 's1', generation: 3, reason: 'session-closed' });
  const closed = events.filter((event) => event.kind === 'session-closed');
  assert.equal(closed.length, 1);
  assert.equal(closed[0].sessionId, 's1');
  assert.equal(closed[0].reason, 'session-closed');
  assert.equal(closed[0].generation, undefined, 'timeline schema does not store generation; filter happens before append');
  assert.equal(events.some((event) => event.kind === 'offline'), false, 'session-closed is an observation boundary, not physical offline');
});

test('G2 evidence: old-generation close from previous session cannot mark the new session closed', () => {
  const { events, sessions, base } = makeHarness();
  sessions.emit('opened', { ...base, sessionId: 'new-session', generation: 1, presence: 'online', state: 'open' });
  sessions.emit('end', { ...base, sessionId: 'old-session', generation: 9 });
  assert.equal(events.filter((event) => event.kind === 'session-closed').length, 0);
  // 新会话自己的 close 才形成边界。
  sessions.emit('end', { ...base, sessionId: 'new-session', generation: 1 });
  assert.equal(events.filter((event) => event.kind === 'session-closed').length, 1);
  assert.equal(events.find((event) => event.kind === 'session-closed').sessionId, 'new-session');
});

test('G2 evidence: session-closed observation boundary yields no complete deep-sleep cycle', () => {
  const { events, sessions, base } = makeHarness();
  sessions.emit('opened', { ...base, sessionId: 's1', generation: 1, presence: 'online', state: 'open' });
  sessions.emit('line', {
    ...base,
    sessionId: 's1',
    generation: 1,
    line: { text: 'entering deep sleep', source: 'device' },
  });
  // 显式关闭是观测边界（不是 physical offline）；深睡等待周期必须被边界收口。
  sessions.emit('end', { ...base, sessionId: 's1', generation: 1, reason: 'session-closed' });
  // 新会话（同设备稳定身份）打开窗口出现深睡唤醒横幅：不得跨 session-closed 确认旧周期。
  sessions.emit('line', {
    ...base,
    sessionId: 's2',
    generation: 1,
    line: { text: 'rst:0x5 (DEEPSLEEP_RESET)', source: 'device' },
  });
  sessions.emit('opened', { ...base, sessionId: 's2', generation: 1, presence: 'online', state: 'open' });

  const derived = deriveTimelineCycles(events);
  assert.equal(derived.wakeups, 0, 'session-closed boundary prevents confirming the old sleep cycle');
  assert.equal(derived.complete, 0);
  const closed = derived.items.find((item) => item.observationBoundary === true);
  assert.ok(closed, 'session-closed is represented as an observation boundary');
  assert.equal(closed.reason, 'session-closed');
});

test('G2 evidence: new session after session-closed resets generation baseline (new session may start at generation 1)', () => {
  const { events, sessions, base } = makeHarness();
  sessions.emit('opened', { ...base, sessionId: 's-old', generation: 5, presence: 'online', state: 'open' });
  sessions.emit('end', { ...base, sessionId: 's-old', generation: 5 });
  sessions.emit('opened', { ...base, sessionId: 's-new', generation: 1, presence: 'online', state: 'open' });
  const online = events.filter((event) => event.kind === 'online');
  assert.equal(online.length, 2, 'new session generation baseline is independent of the closed old session');
  assert.equal(online[1].sessionId, 's-new');
});
