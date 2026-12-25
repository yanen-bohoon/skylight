import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStack, waitUntil } from './harness.mjs';

const REPO = process.argv[2];
const BOOT = 'ESP-ROM:esp32s3-20210327\r\nrst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\nI (10) boot: ready\r\n';
const SLEEP = 'I (2900) deep_sleep: Entering deep sleep for 300 seconds\r\n';
const WAKE = 'ESP-ROM:esp32s3-20210327\r\nrst:0x5 (DEEPSLEEP_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)\r\nI (15) boot: ready\r\n';
const PNP = 'USB\\VID_303A&PID_1001\\SN-PROBE';
const PROJECT = 'proj-probe';

async function scenario(label, fn) {
  try {
    const out = await fn();
    console.log(`SCENARIO ${label}: ${JSON.stringify(out)}`);
  } catch (e) {
    console.log(`SCENARIO ${label} ERROR: ${e?.stack ?? e}`);
  }
}

// 1. cross-session reopen after session-closed while asleep, wake banner in new session open window
await scenario('cross-session-closed-reopen-wake', async () => {
  let inject = false;
  const stack = await createStack({
    initialPorts: [{ path: 'COM7', pnpId: PNP }],
    onOpen: async (t) => { if (inject) t.emitData(WAKE); },
  });
  try {
    const { session } = await stack.openSession({ projectKey: PROJECT, portPath: 'COM7', stableId: PNP });
    stack.latestTransport().emitData(BOOT);
    await waitUntil(async () => (await stack.root.timeline.query({ projectKey: PROJECT, deviceId: PNP })).events.some((e) => e.kind === 'boot'));
    stack.latestTransport().emitData(SLEEP);
    await waitUntil(async () => (await stack.root.timeline.query({ projectKey: PROJECT, deviceId: PNP })).events.some((e) => e.kind === 'sleep-enter'));
    stack.catalog.ports = [];
    stack.latestTransport().emitClose();
    await waitUntil(() => session.getState() === 'waiting-device');
    await waitUntil(async () => (await stack.root.timeline.query({ projectKey: PROJECT, deviceId: PNP })).events.some((e) => e.kind === 'offline'));
    stack.clock.value += 300_000;
    const closed = await stack.callMcp(PROJECT, 'serial_close', { sessionId: session.id });
    await waitUntil(async () => (await stack.root.timeline.query({ projectKey: PROJECT, deviceId: PNP })).events.some((e) => e.kind === 'session-closed'));
    inject = true;
    stack.catalog.ports = [{ path: 'COM7', pnpId: PNP }];
    const { session: s2 } = await stack.openSession({ projectKey: PROJECT, portPath: 'COM7', stableId: PNP });
    await new Promise((r) => setTimeout(r, 400));
    const r = (await stack.callMcp(PROJECT, 'serial_status', { stableId: PNP })).payload;
    const ev = r.events;
    const shape = ev.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch},sid=${e.sessionId})`);
    assert.equal(r.cycles.wakeups, 0, `跨 session-closed 不得确认旧周期唤醒: ${shape}`);
    assert.equal(r.cycles.complete, 0, `跨 session-closed 不得产生完整周期: ${shape}`);
    assert.equal(ev.filter((e) => e.kind === 'wake-boot').length, 1, `wake-boot 必须恰好一条: ${shape}`);
    const closedEvent = ev.find((e) => e.kind === 'session-closed');
    const seg = ev.find((e) => (e.kind === 'online' || e.kind === 'migrated') && e.bootEpoch === 2);
    const boots = ev.filter((e) => e.kind === 'boot');
    const wake = ev.find((e) => e.kind === 'wake-boot');
    assert.ok(closedEvent && seg && wake && boots.length === 2, `事件结构不完整: ${shape}`);
    assert.equal(wake.bootEpoch, 2, `wake-boot 必须归新 epoch: ${shape}`);
    assert.equal(wake.sessionId, s2.id, `wake-boot 必须归新 sessionId: ${shape}`);
    assert.ok(seg.seq > closedEvent.seq && wake.seq > seg.seq, `新段须晚于 session-closed 且 wake-boot 晚于新段开启: ${shape}`);
    assert.equal(boots[1].bootEpoch, 2, `新会话 boot 不得被旧 bootRecordedForEpoch 吞掉: ${shape}`);
    assert.equal(boots[1].sessionId, s2.id, `新会话 boot 必须归新 sessionId: ${shape}`);
    assert.ok(boots[1].seq > seg.seq, `新会话 boot 须晚于新段开启: ${shape}`);
    assert.equal(r.cycles.items[0].complete, false);
    assert.equal(r.cycles.items[0].wakeupConfirmed, false);
    assert.equal(r.cycles.items[0].observationBoundary, false);
    assert.equal(r.cycles.items[0].reason, 'missing-wake-boot-evidence');
    assert.ok(wake.evidenceRefs?.[0]?.sessionId === s2.id && Number.isInteger(wake.evidenceRefs[0].rawByteOffset), 'wake-boot 证据引用归新会话');
    return {
      closedOk: closed.payload?.ok,
      s2: s2.id,
      wakeups: r.cycles.wakeups,
      complete: r.cycles.complete,
      events: shape,
      items: r.cycles.items.map((i) => ({ k: i.startKind, c: i.complete, wc: i.wakeupConfirmed, ob: i.observationBoundary, r: i.reason })),
    };
  } finally { await stack.stop(); }
});

// 2. initial open with waitForDeviceMs retry: first open emits BOOT+SLEEP then throws, second succeeds BOOT
await scenario('initial-open-retry-same-generation', async () => {
  let n = 0;
  const stack = await createStack({
    initialPorts: [{ path: 'COM7', pnpId: PNP }],
    onOpen: async (t) => {
      n += 1;
      if (n === 1) {
        t.emitData(BOOT + SLEEP);
        const err = new Error('denied'); err.code = 'port/access-denied'; throw err;
      }
      t.emitData(BOOT);
    },
  });
  try {
    const res = await stack.callMcp(PROJECT, 'serial_open', { port: 'COM7', stableId: PNP, baudRate: 115200, waitForDeviceMs: 1200 });
    await new Promise((r) => setTimeout(r, 400));
    const evs = (await stack.root.timeline.query({ projectKey: PROJECT, deviceId: PNP })).events;
    const r = (await stack.callMcp(PROJECT, 'serial_status', { stableId: PNP })).payload;
    const kinds = evs.map((e) => e.kind);
    assert.equal(res.payload?.ok, true, JSON.stringify(res));
    assert.equal(n, 2, '应经历首试失败与二试成功');
    assert.deepEqual(kinds, ['online', 'boot'], `失败尝试 BOOT+SLEEP 不得泄漏: ${kinds.join(',')}`);
    assert.equal(evs.filter((e) => e.kind === 'boot').length, 1);
    assert.equal(r.cycles.wakeups, 0);
    assert.equal(r.cycles.complete, 0);
    return {
      openOk: res.payload?.ok, openErr: res.isError, code: res.payload?.error?.code ?? res.payload?.code,
      attempts: n,
      events: evs.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch},val=${e.validity ?? '-'})`),
      wakeups: r.cycles.wakeups, complete: r.cycles.complete,
    };
  } finally { await stack.stop(); }
});

// 3. first open with WAKE banner (DEEPSLEEP_RESET) should not count wakeup
await scenario('initial-open-wake-banner-no-count', async () => {
  const stack = await createStack({
    initialPorts: [{ path: 'COM7', pnpId: PNP }],
    onOpen: async (t) => { t.emitData(WAKE); },
  });
  try {
    await stack.openSession({ projectKey: PROJECT, portPath: 'COM7', stableId: PNP });
    await new Promise((r) => setTimeout(r, 300));
    const r = (await stack.callMcp(PROJECT, 'serial_status', { stableId: PNP })).payload;
    return { wakeups: r.cycles.wakeups, complete: r.cycles.complete, events: r.events.map((e) => `${e.seq}:${e.kind}(ep${e.bootEpoch})`), items: r.cycles.items.map((i) => ({ c: i.complete, r: i.reason, unpaired: i.wakeBootUnpaired })) };
  } finally { await stack.stop(); }
});

// 4. direct DeviceEvidenceService preOnlineBoot generation matching / mismatch
await scenario('preOnlineBoot-generation', async () => {
  const { DeviceEvidenceService } = await import(pathToFileURL(path.join(REPO, 'host/device-evidence.js')).href);
  const appended = []; let seq = 0; let fakeNow = 1800000000000;
  const timeline = { appendBestEffort: (_p, _d, e) => { seq += 1; appended.push({ ...e, seq }); return Promise.resolve(e); } };
  let handlers = {};
  const sessions = {
    onSessionOpened: (fn) => { handlers.opened = fn; return () => {}; },
    onSessionPresence: (fn) => { handlers.presence = fn; return () => {}; },
    onSessionEnd: (fn) => { handlers.end = fn; return () => {}; },
    onLine: (fn) => { handlers.line = fn; return () => {}; },
    onSessionGap: (fn) => { handlers.gap = fn; return () => {}; },
  };
  new DeviceEvidenceService({ timeline, sessions, now: () => fakeNow });
  const base = { projectKey: PROJECT, stableId: PNP, path: 'COM7' };
  const line = (sid, text, gen, cursor) => handlers.line({ ...base, sessionId: sid, generation: gen, line: { text, source: 'serial' }, lineCursor: cursor, offsetBytes: cursor * 20, rawByteOffset: cursor * 20 });
  handlers.presence({ ...base, sessionId: 's1', generation: 1, presence: 'online', state: 'connected' });
  line('s1', 'ESP-ROM:esp32s3-20210327', 1, 1);
  line('s1', SLEEP.trim(), 1, 2);
  handlers.presence({ ...base, sessionId: 's1', generation: 2, presence: 'offline', state: 'waiting-device', lossCause: 'transport-closed' });
  const before = appended.length;
  line('s1', WAKE.split('\r\n')[1], 2, 3); // old generation un-flushed attempt
  handlers.presence({ ...base, sessionId: 's1', path: 'COM7', generation: 3, presence: 'online', state: 'connected' });
  const afterMismatch = appended.slice(before).map((e) => `${e.kind}(ep${e.bootEpoch},gen?)`);
  // now new offline, then gen4 wake line and gen4 online: should flush
  handlers.presence({ ...base, sessionId: 's1', path: 'COM7', generation: 4, presence: 'offline', state: 'waiting-device', lossCause: 'transport-closed' });
  const before2 = appended.length;
  line('s1', WAKE.split('\r\n')[1], 4, 4);
  line('s1', 'ESP-ROM:esp32s3-20210327', 4, 5);
  handlers.presence({ ...base, sessionId: 's1', path: 'COM7', generation: 4, presence: 'online', state: 'connected' });
  const afterMatch = appended.slice(before2).map((e) => `${e.kind}(ep${e.bootEpoch},l=${e.evidenceRefs?.[0]?.lineCursor})`);
  return { afterMismatch, afterMatch };
});

// 5. deriveTimelineCycles boundary/false-count probes
await scenario('derive-false-count', async () => {
  const { deriveTimelineCycles } = await import(pathToFileURL(path.join(REPO, 'host/device-evidence.js')).href);
  const ref = (n) => [{ sessionId: 's1', at: new Date(1800000000000 + n * 1000).toISOString(), source: 'serial', lineCursor: n, rawByteOffset: n * 20, offsetBytes: n * 20 }];
  const at = (n) => new Date(1800000000000 + n * 1000).toISOString();
  const base = () => [
    { seq: 1, kind: 'online', at: at(0), bootEpoch: 1, evidenceRefs: ref(1) },
    { seq: 2, kind: 'boot', at: at(1), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(2) },
    { seq: 3, kind: 'sleep-enter', at: at(2), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(3) },
    { seq: 4, kind: 'offline', at: at(3), bootEpoch: 1, details: { physicalSleep: true }, evidenceRefs: ref(4) },
  ];
  const ev = (seq, kind, extra = {}) => ({ seq, kind, at: at(seq + 10), bootEpoch: 1, validity: 'observed', evidenceRefs: ref(seq), ...extra });
  const cases = {
    positive_online: [...base(), ev(5, 'wake-boot'), { ...ev(6, 'online'), bootEpoch: 2 }, { ...ev(7, 'boot'), bootEpoch: 2 }],
    positive_migrated: [...base(), ev(5, 'wake-boot'), { ...ev(6, 'migrated'), bootEpoch: 2, port: 'COM9' }, { ...ev(7, 'boot'), bootEpoch: 2 }],
    gap_between: [...base(), ev(5, 'wake-boot'), ev(6, 'gap', { reason: 'catalog-scan-failed', validity: 'unverified' }), { ...ev(7, 'online'), bootEpoch: 2 }],
    ambiguous_between: [...base(), ev(5, 'wake-boot'), ev(6, 'ambiguous', { reason: 'identity-ambiguous', validity: 'ambiguous' }), { ...ev(7, 'online'), bootEpoch: 2 }],
    sleep_enter_between: [...base(), ev(5, 'wake-boot'), ev(6, 'sleep-enter'), { ...ev(7, 'online'), bootEpoch: 2 }],
    reset_between: [...base(), ev(5, 'wake-boot'), ev(6, 'reset', { bootEpoch: 2 }), { ...ev(7, 'online'), bootEpoch: 2 }],
    offline_between: [...base(), ev(5, 'wake-boot'), ev(6, 'offline', { details: { physicalSleep: false } }), { ...ev(7, 'online'), bootEpoch: 2 }],
    session_closed_after_wake: [...base(), ev(5, 'wake-boot'), ev(6, 'session-closed'), { ...ev(7, 'online'), bootEpoch: 2 }, { ...ev(8, 'boot'), bootEpoch: 2 }],
    session_closed_before_wake: [...base(), ev(5, 'session-closed'), ev(6, 'wake-boot'), { ...ev(7, 'online'), bootEpoch: 2 }, { ...ev(8, 'boot'), bootEpoch: 2 }],
    no_sleep_enter: [
      { seq: 1, kind: 'online', at: at(0), bootEpoch: 1, evidenceRefs: ref(1) },
      { seq: 2, kind: 'offline', at: at(1), bootEpoch: 1, details: { physicalSleep: false }, evidenceRefs: ref(2) },
      ev(3, 'wake-boot'), { ...ev(4, 'online'), bootEpoch: 2 }, { ...ev(5, 'boot'), bootEpoch: 2 },
    ],
    two_wake_before_online: [...base(), ev(5, 'wake-boot'), ev(6, 'wake-boot'), { ...ev(7, 'online'), bootEpoch: 2 }, { ...ev(8, 'boot'), bootEpoch: 2 }],
    wake_boot_then_online_then_second_wake: [...base(), ev(5, 'wake-boot'), { ...ev(6, 'online'), bootEpoch: 2 }, { ...ev(7, 'boot'), bootEpoch: 2 }, ev(8, 'wake-boot')],
  };
  const out = {};
  for (const [name, events] of Object.entries(cases)) {
    const c = deriveTimelineCycles(events, []);
    out[name] = { w: c.wakeups, c: c.complete, items: c.items.map((i) => `${i.startKind}:${i.complete}:${i.reason}`) };
  }
  assert.equal(out.sleep_enter_between.w, 0, JSON.stringify(out.sleep_enter_between));
  assert.equal(out.sleep_enter_between.c, 0, JSON.stringify(out.sleep_enter_between));
  assert.equal(out.session_closed_before_wake.w, 0, JSON.stringify(out.session_closed_before_wake));
  assert.equal(out.session_closed_before_wake.c, 0, JSON.stringify(out.session_closed_before_wake));
  assert.equal(out.session_closed_after_wake.w, 0);
  assert.equal(out.session_closed_after_wake.c, 0);
  assert.equal(out.positive_online.w, 1);
  assert.equal(out.positive_online.c, 1);
  assert.equal(out.positive_migrated.w, 1);
  assert.equal(out.positive_migrated.c, 1);
  assert.equal(out.gap_between.w, 0);
  assert.equal(out.gap_between.c, 0);
  assert.equal(out.ambiguous_between.w, 0);
  assert.equal(out.ambiguous_between.c, 0);
  return out;
});
