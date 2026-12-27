import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DeviceEvidenceService,
  deriveTimelineCycles,
  isSleepEnterEvidenceLine,
  isWakeBootEvidenceLine,
} from '../host/device-evidence.js';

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
