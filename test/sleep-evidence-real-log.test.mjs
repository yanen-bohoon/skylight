import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DeviceEvidenceService,
  deriveTimelineCycles,
  isSleepEnterEvidenceLine,
  isWakeBootEvidenceLine,
} from '../host/device-evidence.js';
import { SerialLogService } from '../host/serial-service.js';

const PROJECT = 'proj-sleep-feedback';
const STABLE_ID = 'USB\\VID_303A&PID_1001\\SLEEP-SAMPLE';
const SESSION_ID = 'serial-sleep-1';

function createEvidenceHarness({ clock = { value: 1_800_000_000_000 } } = {}) {
  const events = [];
  const handlers = { opened: [], presence: [], end: [], line: [], gap: [] };
  const timeline = {
    async appendBestEffort(projectKey, deviceId, event) {
      const stored = { ...event, seq: events.length + 1, projectKey, deviceId };
      events.push(stored);
      return stored;
    },
    async flush() {},
    async newestSeq() { return events.length; },
    async listDevices() { return [{ projectKey: PROJECT, deviceId: STABLE_ID }]; },
    async query({ projectKey, deviceId }) {
      const list = events.filter((event) => event.projectKey === projectKey && event.deviceId === deviceId);
      return {
        events: list,
        newestSeq: events.length,
        earliestSeq: 1,
        expiredThroughSeq: null,
        expiredCount: 0,
        expired: false,
        truncated: false,
        known: true,
        bootEpoch: 1,
      };
    },
  };
  let generation = 1;
  const sessions = {
    channelGenerationOf: () => generation,
    onSessionOpened: (fn) => { handlers.opened.push(fn); return () => {}; },
    onSessionPresence: (fn) => { handlers.presence.push(fn); return () => {}; },
    onSessionEnd: (fn) => { handlers.end.push(fn); return () => {}; },
    onLine: (fn) => { handlers.line.push(fn); return () => {}; },
    onSessionGap: (fn) => { handlers.gap.push(fn); return () => {}; },
  };
  let cursor = 0;
  const evidence = new DeviceEvidenceService({
    timeline,
    sessions,
    now: () => clock.value,
  });
  const base = () => ({
    projectKey: PROJECT,
    sessionId: SESSION_ID,
    devSessionId: SESSION_ID,
    channelId: `${SESSION_ID}:serial`,
    stableId: STABLE_ID,
    path: 'COM7',
    source: 'serial',
    generation,
    at: new Date(clock.value).toISOString(),
  });
  const online = () => {
    for (const fn of handlers.opened) fn({ ...base(), presence: 'online', state: 'connected' });
  };
  const line = (text, fields = {}) => {
    cursor += 1;
    for (const fn of handlers.line) {
      fn({
        ...base(),
        lineCursor: cursor,
        offsetBytes: cursor * 16,
        lineLength: Buffer.byteLength(text, 'utf8'),
        ...fields,
        line: { text, ...(fields.lineFields ?? {}) },
      });
    }
  };
  const offline = (fields = {}) => {
    for (const fn of handlers.presence) fn({ ...base(), presence: 'offline', ...fields });
  };
  const report = () => evidence.report({ projectKey: PROJECT, deviceIds: [STABLE_ID] });
  const timelineEvents = () => events;
  const nextGeneration = () => { generation += 1; };
  return { evidence, online, line, offline, report, timelineEvents, clock, nextGeneration };
}

test('item 194: sleep/wake predicates reject TX echo and ordinary sleep text, accept real wake wording', () => {
  // Real ESP-IDF declaration and wake wording.
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep for 300 seconds' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'I (15) boot: wake up from deep sleep' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'I (15) boot: woke up from deep sleep' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'I (10) boot: wakeup from deep sleep' }), true);

  // TX line itself (kind/direction/source) is never device RX evidence.
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep for 300 seconds', source: 'human' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep for 300 seconds', kind: 'tx' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep for 300 seconds', direction: 'tx' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (2900) deep_sleep: Entering deep sleep for 300 seconds', source: 'agent' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x5 (DEEPSLEEP_RESET)', source: 'human' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x5 (DEEPSLEEP_RESET)', direction: 'tx' }), false);

  // Ordinary sleep / non-sleep text and negated declarations are not deep-sleep evidence.
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: Entering light sleep' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: entering deep sleep failed' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: not entering deep sleep' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: sleep 60 seconds' }), false);
  assert.equal(isSleepEnterEvidenceLine({ text: 'I (10) app: deep sleep disabled' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'I (10) boot: wakeup from light sleep' }), false);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)' }), false);
});

test('item 194: real sleep log with declaration + wake evidence in one connected segment is not reported missing evidence', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  h.line('I (2900) deep_sleep: Entering deep sleep for 300 seconds');
  // Raw RX continues after wake without a USB disconnect (UART bridge scenario): real ESP-ROM
  // banner and wake log on the same connected session.
  h.line('ESP-ROM:esp32s3-20210327');
  h.line('rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)');
  h.line('I (15) boot: wake up from deep sleep');
  h.line('I (20) boot: RX ready after wake');

  const report = await h.report();
  assert.equal(report.cycles.wakeups, 1, 'declaration + real wake evidence counts as a confirmed wakeup');
  assert.equal(report.cycles.items.length, 1);
  assert.equal(report.cycles.items[0].wakeupConfirmed, true);
  assert.equal(report.cycles.items[0].complete, true);
  assert.equal(report.cycles.items[0].reason, null);
  assert.equal(
    report.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'),
    false,
    'must not report missing wake evidence when wake evidence was observed',
  );
});

test('item 194: TX echo, ordinary sleep text and plain disconnect never count as deep sleep', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');

  // 1) Host TX line matching the sleep declaration (and its device-echoed RX copy).
  const declaration = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds';
  h.line(declaration, {
    source: 'serial',
    lineFields: { source: 'human', kind: 'tx', direction: 'tx' },
  });
  h.line(declaration, {
    hostTime: 1_800_000_000_500,
  });
  // 2) Ordinary application sleep text / negated declarations.
  h.line('I (10) app: Entering light sleep');
  h.line('I (10) app: sleep 60 seconds');
  h.line('I (10) app: not entering deep sleep');
  h.line('I (10) app: entering deep sleep failed');
  // 3) TX echo of a wake-boot line also must not count.
  h.line('rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)', {
    lineFields: { source: 'human', kind: 'tx', direction: 'tx' },
  });

  let report = await h.report();
  assert.equal(h.timelineEvents().some((event) => event.kind === 'sleep-enter'), false, 'no false sleep-enter');
  assert.equal(h.timelineEvents().some((event) => event.kind === 'wake-boot'), false, 'no false wake-boot');
  assert.equal(
    report.unverified.some((entry) => entry.kind === 'deep-sleep'),
    false,
    'a declaration-only open segment is not a missing-evidence deep-sleep cycle',
  );

  // Plain disconnect without sleep evidence: offline is not physical sleep.
  h.offline();
  report = await h.report();
  assert.equal(report.cycles.wakeups, 0);
  const offlineEvent = h.timelineEvents().find((event) => event.kind === 'offline');
  assert.equal(offlineEvent?.details?.physicalSleep, false, 'plain disconnect must not be physicalSleep');
  assert.equal(
    report.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'no-deep-sleep-evidence'),
    true,
  );
});

test('item 194: declaration + physical disconnect without wake evidence still reports missing wake evidence', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  h.line('I (2900) deep_sleep: Entering deep sleep for 300 seconds');
  h.offline();

  const report = await h.report();
  assert.equal(report.cycles.wakeups, 0);
  assert.equal(report.cycles.items[0].wakeupConfirmed, false);
  assert.equal(
    report.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'),
    true,
  );
  assert.equal(
    h.timelineEvents().find((event) => event.kind === 'offline')?.details?.physicalSleep,
    true,
    'declaration followed by physical offline is marked physical sleep',
  );

  // Pure derivation remains conservative about plain disconnect with no declaration.
  const derived = deriveTimelineCycles([
    { seq: 1, kind: 'online', at: '2026-01-01T00:00:00.000Z', evidenceRefs: [] },
    { seq: 2, kind: 'boot', at: '2026-01-01T00:00:01.000Z', validity: 'observed', evidenceRefs: [] },
    { seq: 3, kind: 'offline', at: '2026-01-01T00:00:02.000Z', details: { physicalSleep: false }, evidenceRefs: [] },
  ], []);
  assert.equal(derived.wakeups, 0);
  assert.equal(derived.items[0].complete, false);
  assert.equal(derived.items[0].reason, 'no-deep-sleep-evidence');
});

test('DOT-002: three consecutive same-segment deep-sleep cycles each with two wake texts produce three distinct wakeup cycles', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  const declaration = (index) => `I (${2900 + index}) deep_sleep: Entering deep sleep for 300 seconds`;

  for (let cycle = 1; cycle <= 3; cycle += 1) {
    h.line(declaration(cycle));
    // Two real wake evidence texts per deep sleep on the same UART connection.
    h.line('rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)');
    h.line(`I (${15 + cycle}) boot: wake up from deep sleep`);
  }

  const report = await h.report();
  assert.equal(report.cycles.wakeups, 3, 'three real sleep→wake cycles must not merge or double-count duplicate wake texts');
  assert.equal(report.cycles.complete, 3);
  assert.equal(report.cycles.items.length, 3, 'each sleep→wake pair becomes its own cycle');
  for (const item of report.cycles.items) {
    assert.equal(item.wakeupConfirmed, true);
    assert.equal(item.complete, true);
    assert.equal(item.reason, null);
    assert.equal(item.closedBy, 'wake-boot');
    assert.ok(Array.isArray(item.wakeBootEvidenceRefs));
    assert.equal(item.wakeBootEvidenceRefs.length, 2, 'both wake texts of the same wake are deduplicated into the cycle');
  }
  assert.equal(
    report.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'),
    false,
  );
});

test('DOT-003: TX echo match is consumed once within a short window, so later independent real RX on the same session is recorded', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  const declaration = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds';
  h.line(declaration, {
    source: 'serial',
    lineFields: { source: 'human', kind: 'tx', direction: 'tx' },
  });
  h.line(declaration); // immediate loopback echo: filtered and consumed
  assert.equal(h.timelineEvents().some((event) => event.kind === 'sleep-enter'), false);

  h.line(declaration); // later genuine RX, identical text, same session/generation: must be recorded
  const sleepEvents = h.timelineEvents().filter((event) => event.kind === 'sleep-enter');
  assert.equal(sleepEvents.length, 1);
});

test('DOT-003: TX echo matching expires after a short time window and is cleared across offline/reconnect generations', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  const declaration = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds';
  h.line(declaration, {
    source: 'serial',
    lineFields: { source: 'human', kind: 'tx', direction: 'tx' },
  });
  h.clock.value += 5000; // well past the short echo window
  h.line(declaration);
  assert.equal(h.timelineEvents().filter((event) => event.kind === 'sleep-enter').length, 1,
    'an old TX must not permanently filter a later real RX');

  const h2 = createEvidenceHarness();
  h2.online();
  h2.line('I (1) boot: RX ready');
  h2.line(declaration, {
    source: 'serial',
    lineFields: { source: 'human', kind: 'tx', direction: 'tx' },
  });
  h2.offline();
  h2.nextGeneration();
  h2.online();
  h2.line(declaration);
  assert.equal(h2.timelineEvents().filter((event) => event.kind === 'sleep-enter').length, 1,
    'offline/reconnect generation cleanup must discard unconsumed TX echo entries');
});


test('DOT-005: negated wake wording never counts as positive deep-sleep evidence', async () => {
  for (const text of [
    'I (15) boot: not a wake up from deep sleep',
    'I (15) boot: no wakeup from deep sleep',
    'I (15) boot: wake up from deep sleep failed',
    'I (15) boot: not woke up from deep sleep',
    'I (15) boot: deep sleep wakeup disabled',
  ]) {
    assert.equal(isWakeBootEvidenceLine({ text }), false, text);
  }
  assert.equal(isWakeBootEvidenceLine({ text: 'I (15) boot: wake up from deep sleep' }), true);
  assert.equal(isWakeBootEvidenceLine({ text: 'rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)' }), true);

  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  h.line('I (2900) deep_sleep: Entering deep sleep for 300 seconds');
  h.line('I (2999) boot: not a wake up from deep sleep');
  const report = await h.report();
  assert.equal(report.cycles.wakeups, 0, 'negated wake text must not confirm a wake');
  assert.equal(report.cycles.complete, 0);
  assert.equal(h.timelineEvents().some((event) => event.kind === 'wake-boot'), false);
});

test('DOT-005: pre-online evidence survives generation advance without an extra offline event', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('ESP-ROM:esp32s3-20210327');
  h.line('I (2900) deep_sleep: Entering deep sleep for 300 seconds');
  h.offline();
  h.nextGeneration(); // generation 2: reconnect open-window lines arrive before online
  h.line('rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)', { generation: 2 });
  h.nextGeneration(); // generation 3: online presence adopts the new connection generation
  h.online();
  const report = await h.report();
  assert.equal(report.cycles.wakeups, 1, 'pre-online wake line must flush after generation advance without another offline');
  assert.equal(report.cycles.complete, 1);
  assert.equal(report.cycles.items[0].wakeupConfirmed, true);
  assert.equal(h.timelineEvents().some((event) => event.kind === 'wake-boot'), true);
});

test('DOT-005: multiple deep-sleep rounds staged before online are flushed in order without merging', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  h.offline();
  h.nextGeneration();
  const gen = 2;
  h.line('ESP-ROM:esp32s3-20210327', { generation: gen });
  for (let cycle = 1; cycle <= 2; cycle += 1) {
    h.line(`I (${2900 + cycle}) deep_sleep: Entering deep sleep for 300 seconds`, { generation: gen });
    h.line(`I (${15 + cycle}) boot: wake up from deep sleep`, { generation: gen });
  }
  assert.equal(h.timelineEvents().some((event) => event.kind === 'sleep-enter'), false, 'pre-online lines stay staged');
  h.online();
  const report = await h.report();
  assert.equal(report.cycles.wakeups, 2, 'both pre-online rounds must survive in order');
  const completed = report.cycles.items.filter((item) => item.complete === true);
  assert.equal(completed.length, 2);
  for (const item of completed) {
    assert.equal(item.wakeupConfirmed, true);
    assert.equal(item.sleepEnterObserved, true);
    assert.equal(item.closedBy, 'wake-boot');
  }
});

test('DOT-005: generation advance while online and without offline never completes a deep-sleep cycle', async () => {
  const h = createEvidenceHarness();
  h.online();
  h.line('I (1) boot: RX ready');
  h.line('I (2900) deep_sleep: Entering deep sleep for 300 seconds');
  h.nextGeneration();
  h.online(); // same presence online, new generation, no offline event
  const report = await h.report();
  assert.equal(report.cycles.wakeups, 0);
  assert.equal(report.cycles.items.some((item) => item.complete === true && item.wakeupConfirmed === true), false);
});

class EchoBeforeAckTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.pending = [];
    this.sent = [];
  }
  async open() { this.opened = true; }
  async close() {
    this.closed = true;
    this.closeListener?.();
  }
  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { if (this.errorListener === listener) this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  async setSignals() {}
  write(data) {
    this.sent.push(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    // Full-line echo reaches the read side before the write callback settles.
    this.dataListener?.(Buffer.from(Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')));
    const deferred = Promise.withResolvers();
    this.pending.push(deferred);
    return deferred.promise;
  }
  ackNext() {
    const deferred = this.pending.shift();
    deferred?.resolve({ bytesWritten: 1 });
  }
  emitData(text) { this.dataListener?.(Buffer.from(text, 'utf8')); }
}

function createEchoTimeline(clock) {
  const events = [];
  const timeline = {
    async appendBestEffort(projectKey, deviceId, event) {
      const stored = { ...event, seq: events.length + 1, projectKey, deviceId };
      events.push(stored);
      return stored;
    },
    async flush() {},
    async newestSeq() { return events.length; },
    async listDevices() { return [{ projectKey: PROJECT, deviceId: STABLE_ID }]; },
    async query({ projectKey, deviceId }) {
      const list = events.filter((event) => event.projectKey === projectKey && event.deviceId === deviceId);
      return {
        events: list, newestSeq: events.length, earliestSeq: 1, expiredThroughSeq: null,
        expiredCount: 0, expired: false, truncated: false, known: true, bootEpoch: 1,
      };
    },
  };
  return { events, timeline, clock };
}

test('DOT-005: full-line echo arriving before the write callback is held behind TX and never becomes RX evidence', async () => {
  const clock = { value: 1_800_000_000_000 };
  const { events, timeline } = createEchoTimeline(clock);
  const transport = new EchoBeforeAckTransport();
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM7', pnpId: STABLE_ID, stableId: STABLE_ID }] },
    transportFactory: () => transport,
    now: () => clock.value,
  });
  const evidence = new DeviceEvidenceService({ timeline, sessions: service, now: () => clock.value });
  const session = await service.open({
    projectKey: PROJECT,
    scope: { level: 'project', projectKey: PROJECT },
    path: 'COM7',
    stableId: STABLE_ID,
    baudRate: 115200,
  });
  const declaration = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds';
  const writing = session.write(`${declaration}\n`);
  await Promise.resolve();
  await Promise.resolve();
  session.flushPendingData();
  assert.equal(events.some((event) => event.kind === 'sleep-enter'), false, 'echo before write callback must not be evidence');
  transport.ackNext();
  await writing;
  session.flushPendingData();
  await new Promise((resolve) => setImmediate(resolve));

  const lines = session.getSnapshot().lines;
  assert.deepEqual(lines.map((line) => ({ text: line.text, kind: line.kind, source: line.source })), [
    { text: declaration, kind: 'tx', source: 'human' },
    { text: declaration, kind: undefined, source: undefined },
  ]);
  assert.equal(lines[1].echo, true, 'pre-ack echo is marked as echo rather than a genuine RX line');
  let report = await evidence.report({ projectKey: PROJECT, deviceIds: [STABLE_ID] });
  assert.equal(report.cycles.wakeups, 0);
  assert.equal(events.some((event) => event.kind === 'sleep-enter'), false, 'TX echo must not count as deep-sleep evidence');

  // The looped-back TX entry was consumed by that echo; a genuine identical RX line afterwards is recorded.
  transport.emitData(`${declaration}\n`);
  session.flushPendingData();
  await new Promise((resolve) => setImmediate(resolve));
  report = await evidence.report({ projectKey: PROJECT, deviceIds: [STABLE_ID] });
  assert.equal(events.filter((event) => event.kind === 'sleep-enter').length, 1);
  assert.equal(report.cycles.items.some((item) => item.sleepEnterObserved === true), true);

  await service.dispose();
});

test('item 264: structured sleep telemetry rule accepts exact firmware RX line and rejects non-RX, wrong level, missing fields, and negation/failure', () => {
  const realLine = 'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0';

  // Positive structured telemetry cases (device RX).
  for (const text of [
    realLine,
    `\u001b[32m${realLine}\u001b[0m`,
    `${realLine}\r\n`,
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=1',
    'INFO - sleep: awake=0 ms, until alarm=1000 ms',
    'INFO - sleep: awake=60945ms, until alarm=239054ms, next tick=2, skipped=0',
    'I (12345) sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0',
    'sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next_tick=2, skipped=0',
  ]) {
    assert.equal(isSleepEnterEvidenceLine({ text }), true, text);
  }
  assert.equal(isSleepEnterEvidenceLine({ text: realLine, source: 'serial', direction: 'rx' }), true);

  // Source / direction constraints: TX, echo, non-RX, human, agent, flash are rejected.
  for (const line of [
    { text: realLine, source: 'human' },
    { text: realLine, source: 'agent' },
    { text: realLine, source: 'flash' },
    { text: realLine, kind: 'tx' },
    { text: realLine, direction: 'tx' },
    { text: realLine, direction: 'out' },
    { text: realLine, kind: 'echo' },
    { text: realLine, echo: true },
  ]) {
    assert.equal(isSleepEnterEvidenceLine(line), false, JSON.stringify(line));
  }

  // Non-INFO level, prose-embedded prefix, ordinary sleep text, missing paired fields, invalid values, negation/failure.
  for (const text of [
    `ERROR - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0`,
    `WARN - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0`,
    `I (10) app: ${realLine}`,
    'I (10) app: sleep 60 seconds',
    'I (10) app: sleep mode active',
    'I (10) app: awake=60945 ms, until alarm=239054 ms',
    'INFO - sleep: awake=60945 ms',
    'INFO - sleep: until alarm=239054 ms',
    'INFO - sleep: awake=60945 ms, until alarm=0 ms, next tick=2, skipped=0',
    'INFO - sleep: awake=-1 ms, until alarm=239054 ms, next tick=2, skipped=0',
    'INFO - sleep: awake=60945, until alarm=239054',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms,',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms; extra prose',
    'INFO - not sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, failed',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, cancelled',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, aborted',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, error=1',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, not_entering=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, failure_state=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, abort_reason=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, not-entering=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, error_code=0',
    'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, not entering deep sleep',
    'INFO - sleep: not entering deep sleep',
  ]) {
    assert.equal(isSleepEnterEvidenceLine({ text }), false, text);
  }
});

test('item 264: real firmware sleep telemetry + 13 ms offline + wake confirms cross-cycle report matches timeline events', async () => {
  const realLine = 'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0';
  const h = createEvidenceHarness();
  h.online();
  h.line('ESP-ROM:esp32s3-20210327');
  h.line(realLine, { lineFields: { source: 'serial', direction: 'rx' } });
  h.clock.value += 13;
  h.offline();

  const sleepEvents = h.timelineEvents().filter((event) => event.kind === 'sleep-enter');
  assert.equal(sleepEvents.length, 1, 'structured sleep telemetry must record sleep-enter');
  const offlineEvent = h.timelineEvents().find((event) => event.kind === 'offline');
  assert.equal(offlineEvent?.details?.physicalSleep, true);
  assert.equal(offlineEvent?.details?.sleepEvidence, 'enter-deep-sleep-log');

  const midSleep = await h.report();
  assert.equal(midSleep.cycles.wakeups, 0);
  assert.equal(midSleep.cycles.complete, 0);
  assert.equal(midSleep.cycles.items[0].sleepEnterObserved, true);
  assert.equal(midSleep.cycles.items[0].deepSleepReason, 'missing-wake-boot-evidence');
  assert.notEqual(midSleep.cycles.items[0].deepSleepReason, 'no-deep-sleep-evidence');
  assert.equal(midSleep.cycles.items[0].sleepEnterEvidenceRefs.length > 0, true);
  assert.equal(
    midSleep.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'missing-wake-boot-evidence'),
    true,
  );
  assert.equal(
    midSleep.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'no-deep-sleep-evidence'),
    false,
  );

  // Wake after alarm interval.
  h.clock.value += 239_054;
  h.nextGeneration();
  h.online();
  h.line('rst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)', { lineFields: { source: 'serial', direction: 'rx' } });
  h.line('I (15) boot: wake up from deep sleep', { lineFields: { source: 'serial', direction: 'rx' } });

  const afterWake = await h.report();
  assert.equal(afterWake.cycles.wakeups, 1);
  assert.equal(afterWake.cycles.complete, 1);
  assert.equal(afterWake.cycles.items[0].sleepEnterObserved, true);
  assert.equal(afterWake.cycles.items[0].wakeupConfirmed, true);
  assert.equal(afterWake.cycles.items[0].complete, true);
  assert.equal(afterWake.cycles.items[0].deepSleepReason, null);
  assert.equal(afterWake.cycles.items[0].reason, null);
  assert.equal(afterWake.cycles.items[0].sleepEnterEvidenceRefs.length > 0, true);
  assert.equal(afterWake.cycles.items[0].wakeBootEvidenceRefs.length > 0, true);
  assert.equal(afterWake.unverified.some((entry) => entry.kind === 'deep-sleep'), false);
});

test('item 264: TX echo, ordinary sleep text, and failed/negated structured lines never count as sleep-enter across report', async () => {
  const realLine = 'INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0';
  const h = createEvidenceHarness();
  h.online();
  h.line('ESP-ROM:esp32s3-20210327');

  // Host TX and immediate device echo of the exact structured line.
  h.line(realLine, { lineFields: { source: 'human', kind: 'tx', direction: 'tx' } });
  h.line(realLine, { lineFields: { source: 'serial', direction: 'rx' } });

  // Non-matching sleep lines.
  h.line('I (10) app: sleep 60 seconds');
  h.line(`ERROR - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0`);
  h.line('INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, failed');
  h.line('INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0, error=1');
  h.line('INFO - sleep: awake=60945 ms, until alarm=239054 ms, not_entering=0');
  h.line('INFO - sleep: awake=60945 ms, until alarm=239054 ms, failure_state=0');
  h.line('INFO - sleep: awake=60945 ms, until alarm=239054 ms, abort_reason=0');
  h.line('INFO - sleep: awake=60945 ms');
  h.line('INFO - not sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0');

  assert.equal(h.timelineEvents().some((event) => event.kind === 'sleep-enter'), false);

  h.clock.value += 13;
  h.offline();
  const report = await h.report();
  assert.equal(report.cycles.wakeups, 0);
  assert.equal(report.cycles.complete, 0);
  assert.equal(report.cycles.items[0].sleepEnterObserved, false);
  assert.equal(report.cycles.items[0].deepSleepReason, 'no-deep-sleep-evidence');
  assert.equal(h.timelineEvents().find((event) => event.kind === 'offline')?.details?.physicalSleep, false);
  assert.equal(
    report.unverified.some((entry) => entry.kind === 'deep-sleep' && entry.reason === 'no-deep-sleep-evidence'),
    true,
  );
});
