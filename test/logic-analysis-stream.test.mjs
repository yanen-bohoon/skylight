import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeCaptureCycles,
  buildIntegrity,
  build16BitPhaseRuns,
  buildTimeAxis,
  describeBreakPhases,
  extractEdges,
  getRateInfo,
  measureChannels,
  normalizeBreakOffsets,
  sampleTime,
  unpackSamples,
} from '../host/logic-analysis.js';
import {
  BREAK_TABLE_OVERFLOW_REASON,
  MAX_STORE_BREAKS,
  createBreakTracker,
  createBurstStore,
  createLogicEventRing,
  createStreamRing,
} from '../host/logic-stream.js';
import {
  LA_CLK_EXTERNAL,
  LA_CLK_GPDMA,
  LA_CLK_SW_TOGGLE,
  LA_CLK_TIM4_PWM,
  LA_STATE,
  LA_STAT_FLAGS,
  LA_WIDTH_16,
  LA_WIDTH_8,
  LOGIC_CORE_HZ,
  LOGIC_DWT_WRAP_SECONDS,
  LOGIC_ERROR_CODES,
  LOGIC_LIMITS,
  encodeEdgeCursor,
} from '../host/logic-contract.js';

const TIM4_STATUS = {
  state: LA_STATE.BURST_DONE, width: 8, clk_src: LA_CLK_TIM4_PWM,
  sample_count_req: 8, samples_captured: 8, bytes_captured: 8, capture_cycles: 40,
  pssi_ovr_count: 0, dma_error_count: 0, stream_bytes_sent: 0, stream_chunks: 0,
  stream_dropped_bytes: 0, dma_ht_count: 0, dma_tc_count: 0,
  flags: LA_STAT_FLAGS.COMPLETE, pattern_mask: 0, clk_actual_hz: 80, read_bytes_sent: 8,
};

function baseIntegrity(overrides = {}) {
  return buildIntegrity({
    mode: 'burst',
    status: TIM4_STATUS,
    host: { seqGaps: 0, badFrames: 0, truncatedBytes: 0, hostRingOverwritten: 0, receivedBytes: 8, expectedBytes: 8 },
    config: { width: 8, clkSrc: LA_CLK_TIM4_PWM },
    expectedState: LA_STATE.BURST_DONE,
    ...overrides,
  });
}

test('rate info and time axis: seconds only for TIM4 or calibrated external; self-clock stays samples', () => {
  const tim4 = getRateInfo(TIM4_STATUS);
  assert.equal(tim4.source, 'tim4');
  assert.equal(tim4.hz, 80);
  assert.equal(tim4.known, true);
  assert.equal(sampleTime(4, tim4).seconds, 0.05);
  assert.deepEqual(sampleTime(4, tim4).secondsRational, { numerator: 4, denominator: 80 });

  const external = getRateInfo({ clk_src: LA_CLK_EXTERNAL, clk_actual_hz: 0 });
  assert.equal(external.known, false);
  assert.equal(sampleTime(4, external).seconds, null);
  const calibrated = getRateInfo({ clk_src: LA_CLK_EXTERNAL }, { calibratedExternalHz: 1_000_000 });
  assert.equal(calibrated.known, true);
  assert.equal(calibrated.calibrated, true);
  assert.equal(sampleTime(8, calibrated).seconds, 0.000008);

  for (const clkSrc of [LA_CLK_SW_TOGGLE, LA_CLK_GPDMA]) {
    const rate = getRateInfo({ clk_src: clkSrc, clk_actual_hz: 0 });
    assert.equal(rate.source, 'self-clock');
    assert.equal(rate.known, false);
    assert.equal(sampleTime(8, rate).seconds, null);
  }
  const axis = buildTimeAxis({ ...TIM4_STATUS, clk_src: LA_CLK_SW_TOGGLE, clk_actual_hz: 0 });
  assert.equal(axis.unit, 'sample');
  assert.equal(axis.duration.seconds, null);
  assert.equal(axis.approximate.approximately, true);
  assert.equal(axis.approximate.includesSoftwareOverhead, true);
  assert.equal(axis.absoluteTimeAvailable, false);
});

test('capture_cycles is approximate 160 MHz DWT with ~26.84s wrap risk', () => {
  const small = analyzeCaptureCycles({ captureCycles: 1600, samplesCaptured: 80, rate: { known: true, hz: 80 } });
  assert.equal(small.assumedCoreHz, LOGIC_CORE_HZ);
  assert.equal(small.wrapSeconds, LOGIC_DWT_WRAP_SECONDS);
  assert.ok(Math.abs(small.wrapSeconds - 26.84354559375) < 1e-9);
  assert.equal(small.cyclesPerSample, 20);
  assert.equal(small.approximate, true);
  assert.equal(small.includesSoftwareOverhead, true);
  assert.equal(small.possibleWrap, false);
  assert.equal(analyzeCaptureCycles({ captureCycles: 1600, samplesCaptured: 80, hostDurationMs: 30_000 }).possibleWrap, true);
  assert.equal(analyzeCaptureCycles({ captureCycles: 0xffffffff, samplesCaptured: 2_000_000_000, rate: { known: true, hz: 50_000_000 } }).possibleWrap, true);
});

test('conservative integrity requires zero loss counters, expected state and zero flags', () => {
  assert.equal(baseIntegrity().ok, true);
  assert.deepEqual(baseIntegrity().reasons, []);
  const cases = [
    [{ status: { ...TIM4_STATUS, pssi_ovr_count: 1 } }, 'pssi-ovr'],
    [{ status: { ...TIM4_STATUS, dma_error_count: 1 } }, 'dma-error'],
    [{ status: { ...TIM4_STATUS, stream_dropped_bytes: 1 } }, 'stream-dropped'],
    [{ status: { ...TIM4_STATUS, flags: LA_STAT_FLAGS.OVR } }, 'flags-ovr'],
    [{ status: { ...TIM4_STATUS, flags: LA_STAT_FLAGS.TIMEOUT } }, 'flags-timeout'],
    [{ status: { ...TIM4_STATUS, flags: LA_STAT_FLAGS.DMA_ERR } }, 'flags-dma-err'],
    [{ status: { ...TIM4_STATUS, state: LA_STATE.ERROR } }, 'state-mismatch'],
    [{ status: { ...TIM4_STATUS, bytes_captured: 7 } }, 'samples-bytes-mismatch'],
    [{ status: { ...TIM4_STATUS, stream_bytes_sent: 10, stream_chunks: 0 } }, 'stream-chunks-missing'],
    [{ status: { ...TIM4_STATUS, stream_bytes_sent: 0, stream_chunks: 1 } }, 'stream-chunks-mismatch'],
    [{ mode: 'stream', expectedState: LA_STATE.STREAM_STOPPED, status: { ...TIM4_STATUS, state: LA_STATE.STREAM_STOPPED, stream_bytes_sent: 8, stream_chunks: 999 } }, 'stream-chunks-mismatch'],
    [{ status: { ...TIM4_STATUS, width: 16, samples_captured: 8, bytes_captured: 16 } }, 'width-mismatch'],
    [{ status: { ...TIM4_STATUS, clk_src: LA_CLK_SW_TOGGLE, clk_actual_hz: 0 } }, 'clk-src-mismatch'],
    [{ host: { seqGaps: 1, badFrames: 0, truncatedBytes: 0, hostRingOverwritten: 0, receivedBytes: 8, expectedBytes: 8 } }, 'seq-gap'],
    [{ host: { seqGaps: 0, badFrames: 1, badMagic: 1, truncatedBytes: 0, hostRingOverwritten: 0, receivedBytes: 8, expectedBytes: 8 } }, 'bad-frame'],
    [{ host: { seqGaps: 0, badFrames: 0, truncatedBytes: 0, hostRingOverwritten: 4, receivedBytes: 8, expectedBytes: 8 } }, 'host-ring-overwritten'],
    [{ host: { seqGaps: 0, badFrames: 0, truncatedBytes: 0, hostRingOverwritten: 0, receivedBytes: 4, expectedBytes: 8 } }, 'truncated'],
  ];
  for (const [override, reason] of cases) {
    const result = baseIntegrity(override);
    assert.equal(result.ok, false, reason);
    assert.equal(result.complete, false, reason);
    assert.ok(result.reasons.includes(reason), `${reason} -> ${JSON.stringify(result.reasons)}`);
  }
  const validStreamChunks = buildIntegrity({
    mode: 'stream',
    status: { ...TIM4_STATUS, state: LA_STATE.STREAM_STOPPED, stream_bytes_sent: 8, stream_chunks: 1 },
    expectedState: LA_STATE.STREAM_STOPPED,
  });
  assert.equal(validStreamChunks.ok, true, JSON.stringify(validStreamChunks.reasons));
  const both = buildIntegrity({
    mode: 'stream',
    status: { ...TIM4_STATUS, state: LA_STATE.STREAM_STOPPED, flags: LA_STAT_FLAGS.COMPLETE | LA_STAT_FLAGS.OVR },
    host: { seqGaps: 1, badMagic: 1, badLength: 1, badHeaderCrc: 1, shortFrames: 1, badFrames: 4, truncatedBytes: 2 },
    expectedState: LA_STATE.STREAM_STOPPED,
  });
  for (const reason of ['flags-ovr', 'seq-gap', 'bad-frame', 'bad-magic', 'bad-length', 'bad-header-crc', 'short-frame', 'truncated']) {
    assert.ok(both.reasons.includes(reason), reason);
  }
  const extra = baseIntegrity({ extraReasons: ['capture-in-progress'] });
  assert.equal(extra.ok, false);
  assert.ok(extra.reasons.includes('capture-in-progress'));
});

test('sample unpacking handles 8-bit/16-bit little-endian with odd-byte truncation', () => {
  const bytes = Uint8Array.from([0x34, 0x12, 0x78, 0x56, 0xaa]);
  const eight = unpackSamples(bytes, LA_WIDTH_8);
  assert.deepEqual(eight.samples, [0x34, 0x12, 0x78, 0x56, 0xaa]);
  assert.equal(eight.truncatedBytes, 0);
  const sixteen = unpackSamples(bytes, LA_WIDTH_16);
  assert.deepEqual(sixteen.samples, [0x1234, 0x5678]);
  assert.equal(sixteen.truncatedBytes, 1);
});

test('edge extraction reports exact integer sample indices and paging cursor', () => {
  const bytes = Uint8Array.from([0, 1, 1, 0, 0, 1, 1, 0]);
  const rate = getRateInfo(TIM4_STATUS);
  const rising = extractEdges({ bytes, width: 8, channels: [0], edge: 'rising', rate, limit: 10 });
  assert.equal(rising.ok, true);
  assert.deepEqual(rising.value.edges.map((edge) => edge.sampleIndex), [1, 5]);
  assert.deepEqual(rising.value.edges.map((edge) => edge.direction), ['rising', 'rising']);
  assert.equal(rising.value.edges[0].time.seconds, 1 / 80);
  assert.equal(rising.value.precision, 'sample');
  assert.equal(rising.value.uncertaintySamples, 1);
  const falling = extractEdges({ bytes, width: 8, channelMask: 1, edge: 'falling', rate, limit: 10 });
  assert.deepEqual(falling.value.edges.map((edge) => edge.sampleIndex), [3, 7]);
  const both = extractEdges({ bytes, width: 8, channels: [0], edge: 'both', rate, limit: 10 });
  assert.deepEqual(both.value.edges.map((edge) => edge.sampleIndex), [1, 3, 5, 7]);
  assert.equal(both.value.edges.length <= LOGIC_LIMITS.maxEdgesPage, true);
  const page = extractEdges({ bytes, width: 8, channels: [0], edge: 'both', limit: 2 });
  assert.equal(page.value.edges.length, 2);
  assert.equal(page.value.hasMore, true);
  assert.equal(page.value.nextCursor, encodeEdgeCursor(5, 0, { channels: [0] }));
  const next = extractEdges({ bytes, width: 8, channels: [0], edge: 'both', cursor: page.value.nextCursor, limit: 10 });
  assert.deepEqual(next.value.edges.map((edge) => edge.sampleIndex), [5, 7]);
  const selfClock = extractEdges({ bytes, width: 8, channels: [0], edge: 'rising', rate: getRateInfo({ clk_src: 2 }), limit: 10 });
  assert.equal(selfClock.value.edges[0].time.seconds, null);
  assert.equal(extractEdges({ bytes, width: 8, channels: [8], edge: 'rising' }).error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
  assert.equal(extractEdges({ bytes, width: 8, channels: [0], limit: 1025 }).error.details.reason, 'invalid-limit');
});

test('edges pagination does not duplicate channels jumping on the same sample and rejects bad cursors', () => {
  const bytes = Uint8Array.from([0x00, 0x03, 0x00]);
  const first = extractEdges({ bytes, width: 8, channels: [0, 1], edge: 'both', limit: 1 });
  assert.equal(first.ok, true);
  assert.deepEqual(first.value.edges.map((edge) => `${edge.channel}@${edge.sampleIndex}:${edge.direction}`), ['0@1:rising']);
  assert.equal(first.value.hasMore, true);
  assert.equal(first.value.nextCursor, encodeEdgeCursor(1, 1, { channels: [0, 1] }));
  const pages = [...first.value.edges.map((edge) => `${edge.channel}@${edge.sampleIndex}:${edge.direction}`)];
  let cursor = first.value.nextCursor;
  while (cursor !== null) {
    const page = extractEdges({ bytes, width: 8, channels: [0, 1], edge: 'both', limit: 1, cursor });
    assert.equal(page.ok, true, JSON.stringify(page));
    pages.push(...page.value.edges.map((edge) => `${edge.channel}@${edge.sampleIndex}:${edge.direction}`));
    cursor = page.value.nextCursor;
  }
  assert.deepEqual(pages, ['0@1:rising', '1@1:rising', '0@2:falling', '1@2:falling']);
  assert.equal(new Set(pages).size, pages.length);
  const badString = extractEdges({ bytes, width: 8, channels: [0], cursor: 'xyz' });
  assert.equal(badString.ok, false);
  assert.equal(badString.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
  assert.equal(badString.error.details.reason, 'invalid-cursor');
  assert.equal(badString.executed, false);
  assert.equal(badString.outcome, 'not-executed');
  const badInteger = extractEdges({ bytes, width: 8, channels: [0], cursor: 1 });
  assert.equal(badInteger.ok, false);
  assert.equal(badInteger.error.details.reason, 'invalid-cursor');
  const badChannel = extractEdges({ bytes, width: 8, channels: [0], cursor: encodeEdgeCursor(1, 1, { channels: [0] }) });
  assert.equal(badChannel.ok, false);
  assert.equal(badChannel.error.details.reason, 'invalid-cursor');
});

test('edge cursor is bound to captureId, generation, channels and newest sample', () => {
  const bytes = Uint8Array.from([0x00, 0x03, 0x00]);
  const page = extractEdges({ bytes, width: 8, channels: [0, 1], limit: 1, captureId: 'cap-1', generation: 1 });
  assert.equal(page.ok, true);
  assert.equal(page.value.nextCursor, encodeEdgeCursor(1, 1, { captureId: 'cap-1', generation: 1, channels: [0, 1] }));
  const newCapture = extractEdges({ bytes, width: 8, channels: [0, 1], limit: 10, captureId: 'cap-2', generation: 2, cursor: page.value.nextCursor });
  assert.equal(newCapture.ok, false);
  assert.equal(newCapture.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  assert.equal(newCapture.error.details.reason, 'capture-changed');
  assert.equal(newCapture.error.details.cursorCaptureId, 'cap-1');
  assert.equal(newCapture.executed, false);
  const newGeneration = extractEdges({ bytes, width: 8, channels: [0, 1], limit: 10, captureId: 'cap-1', generation: 2, cursor: page.value.nextCursor });
  assert.equal(newGeneration.ok, false);
  assert.equal(newGeneration.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  assert.equal(newGeneration.error.details.reason, 'generation-changed');
  const changedChannels = extractEdges({ bytes, width: 8, channels: [1, 2], limit: 10, captureId: 'cap-1', generation: 1, cursor: page.value.nextCursor });
  assert.equal(changedChannels.ok, false);
  assert.equal(changedChannels.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  assert.equal(changedChannels.error.details.reason, 'cursor-channels-mismatch');
  assert.deepEqual(changedChannels.error.details.cursorChannels, [0, 1]);
  assert.deepEqual(changedChannels.error.details.currentChannels, [1, 2]);
  for (const ahead of [3, 1000, 999999]) {
    const cursor = encodeEdgeCursor(ahead, 0, { captureId: 'cap-1', generation: 1, channels: [0] });
    const result = extractEdges({ bytes, width: 8, channels: [0], limit: 10, captureId: 'cap-1', generation: 1, cursor });
    assert.equal(result.ok, false, String(ahead));
    assert.equal(result.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(result.error.details.reason, 'cursor-ahead');
    assert.equal(result.error.details.cursorSampleIndex, ahead);
    assert.equal(result.error.details.newestSampleOffset, 3);
  }
});

test('edge and measure sample indices use the oldest buffered offset and reject overwritten cursors', () => {
  const bytes = Uint8Array.from([0x00, 0x03, 0x00]);
  const edges = extractEdges({ bytes, width: 8, channels: [0, 1], limit: 10, sampleBaseOffset: 10 });
  assert.equal(edges.ok, true);
  assert.deepEqual(edges.value.edges.map((edge) => `${edge.channel}@${edge.sampleIndex}:${edge.direction}`), ['0@11:rising', '1@11:rising', '0@12:falling', '1@12:falling']);
  assert.equal(edges.value.sampleBaseOffset, 10);
  assert.equal(edges.value.oldestSampleOffset, 10);
  assert.equal(edges.value.newestSampleOffset, 13);
  assert.equal(edges.value.sampleStart, 10);
  assert.equal(edges.value.sampleEnd, 13);
  const page = extractEdges({ bytes, width: 8, channels: [0, 1], limit: 1, sampleBaseOffset: 10 });
  assert.equal(page.value.nextCursor, encodeEdgeCursor(11, 1, { channels: [0, 1] }));
  const oldCursor = extractEdges({ bytes, width: 8, channels: [0], sampleBaseOffset: 10, cursor: encodeEdgeCursor(9, 0, { channels: [0] }) });
  assert.equal(oldCursor.ok, false);
  assert.equal(oldCursor.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  assert.equal(oldCursor.error.details.reason, 'cursor-too-old');
  const oldOffset = extractEdges({ bytes, width: 8, channels: [0], sampleBaseOffset: 10, offsetSamples: 9 });
  assert.equal(oldOffset.ok, false);
  assert.equal(oldOffset.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  const measure = measureChannels({ bytes, width: 8, channels: [0], sampleBaseOffset: 10 });
  assert.equal(measure.ok, true);
  assert.equal(measure.value.sampleStart, 10);
  assert.equal(measure.value.sampleEnd, 13);
  assert.equal(measure.value.channels[0].lastEdgeSample, 12);
  const oldMeasure = measureChannels({ bytes, width: 8, channels: [0], sampleBaseOffset: 10, offsetSamples: 9 });
  assert.equal(oldMeasure.ok, false);
  assert.equal(oldMeasure.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  assert.equal(oldMeasure.error.details.reason, 'offset-too-old');
  assert.equal(oldMeasure.executed, false);
  assert.equal(oldMeasure.outcome, 'not-executed');
});

test('16-bit channel 8+ edges and measurements use LE samples', () => {
  const bytes = Uint8Array.from([0, 0, 0, 1, 0, 1, 0, 0]);
  const rate = getRateInfo(TIM4_STATUS);
  const rising = extractEdges({ bytes, width: 16, channels: [8], edge: 'rising', rate, limit: 10 });
  assert.equal(rising.ok, true);
  assert.deepEqual(rising.value.edges.map((edge) => edge.sampleIndex), [1]);
  const measure = measureChannels({ bytes, width: 16, channels: [8], rate });
  assert.equal(measure.ok, true);
  assert.equal(measure.value.channels[0].pulseWidth.high.firstSamples, 2);
  assert.equal(measure.value.rate.source, 'tim4');
  assert.equal(measure.value.precision, 'sample');
});

test('measurement oracle: pulse high/low, period, duty exact in samples and TIM4 seconds', () => {
  const bytes = Uint8Array.from([0, 1, 1, 0, 0, 1, 1, 0]);
  const rate = getRateInfo(TIM4_STATUS);
  const result = measureChannels({ bytes, width: 8, channels: [0], rate });
  assert.equal(result.ok, true);
  const channel = result.value.channels[0];
  assert.equal(channel.edgeCount, 4);
  assert.equal(channel.risingCount, 2);
  assert.equal(channel.fallingCount, 2);
  assert.equal(channel.pulseWidth.high.firstSamples, 2);
  assert.equal(channel.pulseWidth.high.minSamples, 2);
  assert.equal(channel.pulseWidth.high.maxSamples, 2);
  assert.equal(channel.pulseWidth.low.firstSamples, 2);
  assert.equal(channel.period.firstSamples, 4);
  assert.equal(channel.dutyCycle.first, 0.5);
  assert.ok(Math.abs(channel.period.minSeconds - 0.05) < 1e-12);
  assert.ok(Math.abs(channel.pulseWidth.high.minSeconds - 0.025) < 1e-12);
  assert.equal(result.value.precision, 'sample');
  // Window starts low and ends low: low phases are open at both boundaries.
  assert.equal(channel.truncated.start, true);
  assert.equal(channel.truncated.end, true);
  assert.equal(channel.incomplete.highPulseOpenAtStart, false);
  assert.equal(channel.incomplete.highPulseOpenAtEnd, false);
  assert.equal(channel.incomplete.lowPulseOpenAtStart, true);
  assert.equal(channel.incomplete.lowPulseOpenAtEnd, true);

  const self = measureChannels({ bytes, width: 8, channels: [0], rate: getRateInfo({ clk_src: 3 }) });
  assert.equal(self.value.channels[0].period.firstSamples, 4);
  assert.equal(self.value.channels[0].period.minSeconds, null);
  assert.equal(self.value.channels[0].period.seconds, null);

  const flat = measureChannels({ bytes: Uint8Array.from([0, 0, 0, 0]), width: 8, channels: [0], rate });
  assert.equal(flat.value.channels[0].flat, true);
  assert.equal(flat.value.channels[0].edgeCount, 0);

  const truncatedWindow = measureChannels({ bytes, width: 8, channels: [0], rate, offsetSamples: 1, sampleCount: 3 });
  assert.equal(truncatedWindow.value.channels[0].incomplete.highPulseOpenAtStart, true);
  assert.equal(truncatedWindow.value.channels[0].incomplete.highPulseOpenAtEnd, false);
  assert.equal(truncatedWindow.value.channels[0].incomplete.lowPulseOpenAtEnd, true);
  assert.equal(truncatedWindow.value.channels[0].truncated.any, true);
  assert.equal(measureChannels({ bytes, width: 8, channels: [0], sampleCount: LOGIC_LIMITS.maxMeasureSamples + 1 }).error.details.reason, 'sample-count-limit');
});

test('bounded stream ring evicts sample-aligned bytes, counts overwrite and expires old cursor', () => {
  const ring = createStreamRing({ capacityBytes: 8, sampleBytes: 2 });
  assert.equal(ring.append(Uint8Array.from([0, 1, 2, 3])), 4);
  assert.equal(ring.append(Uint8Array.from([4, 5, 6, 7])), 4);
  assert.equal(ring.append(Uint8Array.from([8, 9, 10, 11])), 4);
  const stats = ring.stats();
  assert.equal(stats.totalBytes, 12);
  assert.equal(stats.bufferedBytes, 8);
  assert.equal(stats.oldestOffset, 4);
  assert.equal(stats.newestOffset, 12);
  assert.equal(stats.overwrittenBytes, 4);
  const old = ring.read(0, 4);
  assert.equal(old.ok, false);
  assert.equal(old.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  assert.equal(old.oldestOffset, 4);
  const current = ring.read(4, 8);
  assert.equal(current.ok, true);
  assert.deepEqual([...current.bytes], [4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(current.eof, true);
  assert.deepEqual([...ring.allBytes()], [4, 5, 6, 7, 8, 9, 10, 11]);
  // Large chunk larger than ring evicts everything earlier and stays aligned.
  ring.append(Uint8Array.from([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33]));
  assert.equal(ring.stats().bufferedBytes, 8);
  assert.equal(ring.stats().oldestOffset, 18);
  assert.deepEqual([...ring.allBytes()], [26, 27, 28, 29, 30, 31, 32, 33]);
  assert.equal(createBurstStore({ maxBytes: 4 }).append(Uint8Array.from([1, 2, 3, 4, 5, 6])), 4);
  const burst = createBurstStore({ maxBytes: 4 });
  burst.append(Uint8Array.from([1, 2, 3, 4, 5, 6]));
  assert.equal(burst.stats().totalBytes, 4);
  assert.equal(burst.stats().overflowBytes, 2);
  assert.deepEqual([...burst.allBytes()], [1, 2, 3, 4]);
});

test('event ring caps at 4096, pages by integer cursor and expires old/old-generation cursors', () => {
  let clock = 100;
  const ring = createLogicEventRing({ capacity: 4, now: () => clock });
  assert.equal(ring.capacity, 4);
  for (let index = 0; index < 6; index += 1) {
    clock += 10;
    ring.append(`event-${index}`, { index }, { captureId: 'cap-a', generation: 2 });
  }
  assert.equal(ring.stats().dropped, 2);
  assert.equal(ring.stats().oldestSeq, 3);
  assert.equal(ring.stats().newestSeq, 6);
  const page = ring.read({ afterCursor: 2, limit: 2, captureId: 'cap-a', generation: 2 });
  assert.equal(page.ok, true);
  assert.deepEqual(page.events.map((event) => event.seq), [3, 4]);
  assert.equal(page.nextCursor, 4);
  assert.equal(page.hasMore, true);
  const next = ring.read({ afterCursor: 4, limit: 2, captureId: 'cap-a', generation: 2 });
  assert.deepEqual(next.events.map((event) => event.seq), [5, 6]);
  assert.equal(next.hasMore, false);
  const ahead = ring.read({ afterCursor: 99, captureId: 'cap-a', generation: 2 });
  assert.equal(ahead.ok, false);
  assert.equal(ahead.reason, 'cursor-ahead');
  const tooOld = ring.read({ afterCursor: 1, captureId: 'cap-a', generation: 2 });
  assert.equal(tooOld.ok, false);
  assert.equal(tooOld.reason, 'cursor-too-old');
  const gen = ring.read({ afterCursor: 5, captureId: 'cap-a', generation: 3 });
  assert.equal(gen.ok, false);
  assert.equal(gen.reason, 'generation-changed');
  const ranged = ring.read({ afterCursor: 2, captureId: 'cap-a', generation: 2, fromMs: 130, toMs: 150 });
  assert.deepEqual(ranged.events.map((event) => event.seq), [3, 4]);
  assert.equal(ring.read({ limit: 513 }).reason, 'invalid-limit');
  const maxRing = createLogicEventRing({ capacity: 9999 });
  assert.equal(maxRing.capacity, LOGIC_LIMITS.maxEventsRing);
});

test('capture stores retain break offsets for seq gaps/bad frames/resync and coalesce same offset', () => {
  const burst = createBurstStore({ maxBytes: 16 });
  burst.append(Uint8Array.from([1, 2, 3]));
  burst.addBreak(burst.stats().newestOffset, 'seq-gap');
  burst.addBreak(3, ['bad-frame', 'resync']);
  assert.equal(burst.stats().newestOffset, 3);
  burst.append(Uint8Array.from([4, 5]));
  assert.deepEqual(burst.breaks(), [
    { offsetBytes: 3, reason: 'seq-gap', reasons: ['seq-gap', 'bad-frame', 'resync'] },
  ]);
  assert.equal(burst.stats().breakCount, 1);
  assert.equal(burst.stats().breaksDropped, 0);

  const ring = createStreamRing({ capacityBytes: 8, sampleBytes: 1 });
  ring.append(Uint8Array.from([1, 2, 3, 4]));
  ring.addBreak(4, 'resync');
  ring.append(Uint8Array.from([5, 6, 7, 8]));
  ring.addBreak(8, 'bad-magic');
  ring.append(Uint8Array.from([9, 10, 11, 12]));
  assert.deepEqual(ring.breaks().map((entry) => [entry.offsetBytes, entry.reason]), [[4, 'resync'], [8, 'bad-magic']]);
  assert.equal(ring.stats().breakCount, 2);
  assert.equal(ring.stats().breaksDropped, 0);
});

test('measurement segments at breaks and excludes cross-gap highPulse/period/duty fakes', () => {
  // Concatenating these payloads without break metadata produces 5/6/0.8333.
  const bytes = Uint8Array.from([0, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0]);
  const continuous = measureChannels({ bytes, width: 8, channels: [0] });
  assert.equal(continuous.value.channels[0].pulseWidth.high.firstSamples, 5);
  assert.equal(continuous.value.channels[0].period.firstSamples, 6);
  assert.ok(Math.abs(continuous.value.channels[0].dutyCycle.first - 5 / 6) < 1e-12);

  const segmented = measureChannels({
    bytes,
    width: 8,
    channels: [0],
    breaks: [{ offsetBytes: 4, reason: 'seq-gap' }],
  });
  assert.equal(segmented.ok, true, JSON.stringify(segmented));
  assert.equal(segmented.value.complete, false);
  assert.deepEqual(segmented.value.gapRanges, [{
    startSample: 4,
    endSample: 4,
    atSample: 4,
    offsetBytes: 4,
    offsetSamples: 4,
    reason: 'seq-gap',
    reasons: ['seq-gap'],
  }]);
  assert.deepEqual(segmented.value.segments, [
    { startSample: 0, endSample: 4, sampleCount: 4 },
    { startSample: 4, endSample: 11, sampleCount: 7 },
  ]);
  const channel = segmented.value.channels[0];
  assert.equal(channel.pulseWidth.high.count, 1);
  assert.equal(channel.pulseWidth.high.firstSamples, 3);
  assert.notEqual(channel.pulseWidth.high.firstSamples, 5);
  assert.equal(channel.period.count, 0);
  assert.equal(channel.dutyCycle.count, 0);
  assert.notEqual(channel.dutyCycle.first, 5 / 6);
  assert.equal(channel.pulseWidth.high.complete, false);
  assert.equal(channel.incomplete.dueToBreaks, true);
  assert.equal(channel.incomplete.highPulseOpenAtSegmentBoundary, true);
  assert.ok(segmented.value.completeness.reasons.includes('seq-gap'));
  assert.ok(segmented.value.incompleteReasons.includes('seq-gap'));

  // Sample-offset and bare numeric break inputs are accepted too.
  const bySample = measureChannels({ bytes, width: 8, channels: [0], breaks: [{ offsetSamples: 4, reason: 'bad-frame' }] });
  assert.equal(bySample.value.gapRanges.length, 1);
  assert.equal(bySample.value.gapRanges[0].reason, 'bad-frame');
  assert.equal(bySample.value.channels[0].period.count, 0);
  const byNumber = measureChannels({ bytes, width: 8, channels: [0], breaks: [4] });
  assert.equal(byNumber.value.gapRanges.length, 1);
  assert.equal(byNumber.value.channels[0].period.count, 0);
});

test('multi-segment measurement window splits at every break and reports all gap ranges', () => {
  const bytes = Uint8Array.from([
    0, 1, 1, 1,
    1, 1, 0, 1, 1, 1, 0,
    1, 1, 0, 1, 1, 1, 0,
  ]);
  const result = measureChannels({
    bytes,
    width: 8,
    channels: [0],
    breaks: [
      { offsetBytes: 4, reason: 'seq-gap' },
      { offsetBytes: 11, reason: 'bad-magic' },
    ],
    offsetSamples: 2,
    sampleCount: 14,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.value.segments, [
    { startSample: 2, endSample: 4, sampleCount: 2 },
    { startSample: 4, endSample: 11, sampleCount: 7 },
    { startSample: 11, endSample: 16, sampleCount: 5 },
  ]);
  assert.deepEqual(result.value.gapRanges.map((gap) => [gap.startSample, gap.endSample, gap.reasons]), [
    [4, 4, ['seq-gap']],
    [11, 11, ['bad-magic']],
  ]);
  assert.equal(result.value.channels[0].period.count, 0);
  assert.equal(result.value.channels[0].dutyCycle.count, 0);
  assert.equal(result.value.channels[0].pulseWidth.high.firstSamples, 3);
  assert.notEqual(result.value.channels[0].pulseWidth.high.firstSamples, 5);
  assert.ok(result.value.completeness.reasons.includes('seq-gap'));
  assert.ok(result.value.completeness.reasons.includes('bad-magic'));
});

test('16-bit breaks convert byte offsets to sample boundaries and exclude an unaligned straddling sample', () => {
  const bytes = Uint8Array.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
  // Revised: an unproven unaligned break no longer splices buffer bytes 2/3
  // into a straddling sample; only the trusted prefix is measured and the
  // phase-unknown suffix is excluded.
  const unproven = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, reason: 'bad-frame' }],
  });
  assert.equal(unproven.value.complete, false);
  assert.ok(unproven.value.completenessReasons.includes('phase-unknown'));
  assert.equal(unproven.value.gapRanges[0].aligned, false);
  assert.equal(unproven.value.gapRanges[0].phase, 'unknown');
  assert.deepEqual(unproven.value.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(unproven.value.channels[0].pulseWidth.high.count, 0);

  // Explicit lost-byte proof converts the same byte offset into a trustworthy
  // sample boundary: byte 3 becomes the low byte of sample 1 and pairs with
  // byte 4, while the orphan byte 2 is discarded.
  const reanchored = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, lostByteCount: 1, reason: 'bad-frame' }],
  });
  assert.equal(reanchored.value.phaseUnknown, false);
  assert.equal(reanchored.value.gapRanges[0].phase, 'known');
  assert.equal(reanchored.value.gapRanges[0].postPhase, 0);
  assert.deepEqual(reanchored.value.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
    { startSample: 1, endSample: 3, sampleCount: 2, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(reanchored.value.channels[0].pulseWidth.high.count, 0);
});

test('16-bit breaks default to phase-unknown fail-closed; explicit even/lost-byte proof reanchors pairing', () => {
  const bytes = Uint8Array.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00]);
  const continuous = measureChannels({ bytes, width: LA_WIDTH_16, channels: [0] });
  assert.equal(continuous.value.channels[0].pulseWidth.high.firstSamples, 2);

  // Old assumption (aligned offset => splice continues pairing) is a defect:
  // an even offsetBytes says nothing about the parity of the lost byte count.
  const alignedDefault = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 4, reason: 'seq-gap' }],
  });
  assert.equal(alignedDefault.value.complete, false);
  assert.ok(alignedDefault.value.completenessReasons.includes('phase-unknown'));
  assert.equal(alignedDefault.value.phaseUnknown, true);
  const alignedGap = alignedDefault.value.gapRanges[0];
  assert.equal(alignedGap.phase, 'unknown');
  assert.equal(alignedGap.phaseUnknown, true);
  assert.deepEqual([alignedGap.startSample, alignedGap.endSample], [2, 4]);
  assert.deepEqual(alignedDefault.value.segments, [
    { startSample: 0, endSample: 2, sampleCount: 2, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(alignedDefault.value.channels[0].pulseWidth.high.count, 0);
  assert.equal(alignedDefault.value.channels[0].complete, false);
  assert.ok(alignedDefault.value.channels[0].incompleteReasons.includes('phase-unknown'));

  // Explicit proof that exactly two bytes were lost (even loss) keeps the
  // sample boundary and restores the original pairing from the break byte.
  const alignedReanchored = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 4, lostByteCount: 2, reason: 'seq-gap' }],
  });
  assert.equal(alignedReanchored.value.phaseUnknown, false);
  assert.ok(!alignedReanchored.value.completenessReasons.includes('phase-unknown'));
  assert.equal(alignedReanchored.value.gapRanges[0].phase, 'known');
  assert.equal(alignedReanchored.value.gapRanges[0].phaseSource, 'lost-byte-count');
  assert.equal(alignedReanchored.value.gapRanges[0].postPhase, 0);
  assert.deepEqual(alignedReanchored.value.gapRanges.map((gap) => [gap.startSample, gap.endSample]), [[2, 2]]);
  assert.deepEqual(alignedReanchored.value.segments, [
    { startSample: 0, endSample: 2, sampleCount: 2, phase: 'known', phaseUnknown: false },
    { startSample: 2, endSample: 4, sampleCount: 2, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(alignedReanchored.value.channels[0].pulseWidth.high.count, 0);
  assert.equal(alignedReanchored.value.channels[0].complete, false);
  assert.equal(alignedReanchored.value.precision, 'sample');

  // Unaligned break with no proof: only the phase-aligned prefix sample is
  // trusted; the suffix is excluded instead of pairing across the break.
  const unalignedDefault = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, reason: 'bad-frame' }],
  });
  assert.equal(unalignedDefault.value.gapRanges[0].aligned, false);
  assert.equal(unalignedDefault.value.gapRanges[0].phase, 'unknown');
  assert.equal(unalignedDefault.value.gapRanges[0].phaseUnknown, true);
  assert.deepEqual(unalignedDefault.value.gapRanges.map((gap) => [gap.startSample, gap.endSample]), [[1, 4]]);
  assert.deepEqual(unalignedDefault.value.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(unalignedDefault.value.channels[0].pulseWidth.high.count, 0);

  // Explicit odd lost-byte proof is also usable when supplied structurally:
  // offsetBytes 3 + 1 lost byte => next byte is a low byte (postPhase 0) and
  // pairing restarts at the first post-break byte (sample index 1).
  const unalignedReanchored = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, lostByteCount: 1, reason: 'bad-frame' }],
  });
  assert.equal(unalignedReanchored.value.gapRanges[0].phase, 'known');
  assert.equal(unalignedReanchored.value.gapRanges[0].postPhase, 0);
  assert.deepEqual(unalignedReanchored.value.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
    { startSample: 1, endSample: 3, sampleCount: 2, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(unalignedReanchored.value.channels[0].pulseWidth.high.count, 0);
});

test('break table capacity boundary keeps 16384 entries and overflow is fail-closed', () => {
  assert.equal(MAX_STORE_BREAKS, 16384);
  const store = createBurstStore({ maxBytes: 20000 });
  store.append(new Uint8Array(16384));
  for (let index = 0; index < MAX_STORE_BREAKS; index += 1) {
    assert.notEqual(store.addBreak(index, 'synthetic'), null);
  }
  let stats = store.stats();
  assert.equal(stats.breakCount, MAX_STORE_BREAKS);
  assert.equal(stats.breaksDropped, 0);
  assert.equal(stats.breaksOverflow, false);
  assert.equal(stats.firstDroppedOffsetBytes, undefined);
  assert.equal(store.breaks().length, MAX_STORE_BREAKS);

  // Same-offset coalescing still works at capacity and is not a dropped break.
  store.addBreak(MAX_STORE_BREAKS - 1, 'resync');
  assert.equal(store.breaks().at(-1).reasons.includes('resync'), true);
  assert.equal(store.stats().breaksDropped, 0);

  // The next distinct offset cannot be stored: it becomes a taint-to-end sentinel.
  assert.equal(store.addBreak(16388, 'seq-gap'), null);
  stats = store.stats();
  assert.equal(stats.breakCount, MAX_STORE_BREAKS);
  assert.equal(stats.breaksDropped, 1);
  assert.equal(stats.breaksOverflow, true);
  assert.equal(stats.firstDroppedOffsetBytes, 16388);
  const list = store.breaks();
  assert.equal(list.length, MAX_STORE_BREAKS + 1);
  assert.deepEqual(list.at(-1), {
    offsetBytes: 16388,
    reason: BREAK_TABLE_OVERFLOW_REASON,
    reasons: [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap'],
    overflow: true,
    taintToEnd: true,
    droppedBreaks: 1,
  });
});

test('overflow sentinel copied from a source break table merges droppedBreaks, earliest offset and dedupes reasons', () => {
  const source = createBreakTracker({ maxBreaks: 1 });
  source.add(0, 'seq-gap');
  for (let index = 1; index <= 5; index += 1) source.add(index, 'seq-gap');
  assert.equal(source.stats().breaksDropped, 5);
  const sourceList = source.list();
  assert.deepEqual(sourceList.at(-1), {
    offsetBytes: 1,
    reason: BREAK_TABLE_OVERFLOW_REASON,
    reasons: [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap'],
    overflow: true,
    taintToEnd: true,
    droppedBreaks: 5,
  });

  const target = createBreakTracker({ maxBreaks: 1 });
  for (const entry of sourceList) target.add(entry.offsetBytes, entry.reasons, entry);
  const targetStats = target.stats();
  assert.equal(targetStats.breakCount, 1);
  assert.equal(targetStats.breaksDropped, 5);
  assert.equal(targetStats.breaksOverflow, true);
  assert.equal(targetStats.firstDroppedOffsetBytes, 1);
  const targetList = target.list();
  assert.equal(targetList.length, 2);
  assert.deepEqual(targetList.at(-1), {
    offsetBytes: 1,
    reason: BREAK_TABLE_OVERFLOW_REASON,
    reasons: [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap'],
    overflow: true,
    taintToEnd: true,
    droppedBreaks: 5,
  });

  // Accumulate into an existing overflow and keep the earliest dropped offset.
  const earlier = createBreakTracker({ maxBreaks: 1 });
  earlier.add(0, 'seq-gap');
  earlier.add(4, 'bad-frame');
  earlier.add(1, [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap'], {
    overflow: true,
    taintToEnd: true,
    droppedBreaks: 5,
  });
  const earlierStats = earlier.stats();
  assert.equal(earlierStats.breaksDropped, 6);
  assert.equal(earlierStats.firstDroppedOffsetBytes, 1);
  const earlierSentinel = earlier.list().at(-1);
  assert.equal(earlierSentinel.offsetBytes, 1);
  assert.equal(earlierSentinel.overflow, true);
  assert.equal(earlierSentinel.taintToEnd, true);
  assert.equal(earlierSentinel.droppedBreaks, 6);
  assert.deepEqual(earlierSentinel.reasons, [BREAK_TABLE_OVERFLOW_REASON, 'bad-frame', 'seq-gap']);
});

test('overflowed break table never splices the tainted suffix into fake pulse/period/duty', () => {
  // Same sample layout as the P1-1 reproduction: concatenating without the
  // dropped break at offset 16388 yields highPulse=5, period=6, duty=5/6.
  const store = createBurstStore({ maxBytes: 20000 });
  store.append(new Uint8Array(16384));
  for (let index = 0; index < MAX_STORE_BREAKS; index += 1) store.addBreak(index, 'synthetic');
  store.append(Uint8Array.from([0, 1, 1, 1]));
  assert.equal(store.addBreak(16388, 'seq-gap'), null);
  store.append(Uint8Array.from([1, 1, 0, 1, 1, 1, 0]));
  const result = measureChannels({
    bytes: store.allBytes(),
    width: 8,
    channels: [0],
    offsetSamples: 16384,
    sampleCount: 11,
    breaks: store.breaks(),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.complete, false);
  assert.ok(result.value.completeness.reasons.includes(BREAK_TABLE_OVERFLOW_REASON));
  assert.ok(result.value.completeness.reasons.includes('seq-gap'));
  assert.deepEqual(result.value.segments, [
    { startSample: 16384, endSample: 16388, sampleCount: 4 },
  ]);
  const channel = result.value.channels[0];
  assert.equal(channel.complete, false);
  assert.equal(channel.pulseWidth.high.complete, false);
  assert.equal(channel.period.complete, false);
  assert.equal(channel.dutyCycle.complete, false);
  assert.equal(channel.pulseWidth.high.firstSamples, null);
  assert.notEqual(channel.pulseWidth.high.firstSamples, 5);
  assert.equal(channel.period.firstSamples, null);
  assert.notEqual(channel.period.firstSamples, 6);
  assert.equal(channel.dutyCycle.first, null);
  assert.notEqual(channel.dutyCycle.first, 5 / 6);
  const gap = result.value.gapRanges.find((entry) => entry.overflow === true);
  assert.equal(gap.startSample, 16388);
  assert.equal(gap.endSample, 16395);
  assert.equal(gap.taintToEnd, true);
  assert.equal(gap.reason, BREAK_TABLE_OVERFLOW_REASON);

  // If the earliest dropped break precedes the window, the whole window is
  // untrusted and no samples are measured.
  const tainted = measureChannels({
    bytes: Uint8Array.from([0, 1, 1, 0]),
    width: 8,
    channels: [0],
    breaks: [{ offsetBytes: 0, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, taintToEnd: true }],
  });
  assert.equal(tainted.value.complete, false);
  assert.deepEqual(tainted.value.segments, []);
  assert.equal(tainted.value.channels[0].edgeCount, 0);
  assert.ok(tainted.value.completeness.reasons.includes(BREAK_TABLE_OVERFLOW_REASON));
});

test('edge extraction respects breaks and never emits a deltaSamples=1 edge across a gap', () => {
  const gapBytes = Uint8Array.from([0, 0, 1, 1]);
  const continuous = extractEdges({ bytes: gapBytes, width: 8, channels: [0], limit: 10 });
  assert.deepEqual(continuous.value.edges.map((entry) => [entry.sampleIndex, entry.direction, entry.deltaSamples]), [
    [2, 'rising', 1],
  ]);

  const broken = extractEdges({
    bytes: gapBytes,
    width: 8,
    channels: [0],
    limit: 10,
    breaks: [{ offsetBytes: 2, reason: 'seq-gap' }],
  });
  assert.equal(broken.ok, true, JSON.stringify(broken));
  assert.deepEqual(broken.value.edges, []);
  assert.equal(broken.value.complete, false);
  assert.ok(broken.value.completeness.reasons.includes('seq-gap'));
  assert.ok(broken.value.incompleteReasons.includes('seq-gap'));
  assert.deepEqual(broken.value.gapRanges.map((gap) => [gap.startSample, gap.endSample, gap.reasons]), [
    [2, 2, ['seq-gap']],
  ]);
  assert.equal(broken.value.edges.some((edge) => edge.deltaSamples === 1 && edge.sampleIndex === 2), false);

  // Edges entirely inside contiguous segments remain exact.
  const mixed = extractEdges({
    bytes: Uint8Array.from([0, 1, 1, 0]),
    width: 8,
    channels: [0],
    limit: 10,
    breaks: [{ offsetBytes: 2, reason: 'seq-gap' }],
  });
  assert.deepEqual(mixed.value.edges.map((entry) => [entry.sampleIndex, entry.direction, entry.deltaSamples]), [
    [1, 'rising', 1],
    [3, 'falling', 1],
  ]);
  assert.equal(mixed.value.complete, false);

  // Pagination across a break matches the unpaginated edge list.
  const paginatedBytes = Uint8Array.from([0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 1, 1, 0, 1, 0, 0]);
  const paginatedBreaks = [
    { offsetBytes: 4, reason: 'seq-gap' },
    { offsetBytes: 9, reason: 'bad-frame' },
  ];
  const all = extractEdges({ bytes: paginatedBytes, width: 8, channels: [0, 1], breaks: paginatedBreaks, limit: 1024 });
  const collected = [];
  let cursor = null;
  let guard = 0;
  do {
    const page = extractEdges({
      bytes: paginatedBytes,
      width: 8,
      channels: [0, 1],
      breaks: paginatedBreaks,
      limit: 1,
      ...(cursor === null ? {} : { cursor }),
    });
    assert.equal(page.ok, true, JSON.stringify(page));
    collected.push(...page.value.edges.map((entry) => `${entry.channel}@${entry.sampleIndex}:${entry.direction}`));
    cursor = page.value.nextCursor;
    guard += 1;
  } while (cursor !== null && guard < 200);
  assert.deepEqual(
    collected,
    all.value.edges.map((entry) => `${entry.channel}@${entry.sampleIndex}:${entry.direction}`),
  );
  assert.equal(collected.some((entry) => entry.startsWith('0@4:') || entry.startsWith('0@9:')), false);

  // 16-bit unaligned break without proof suppresses the phase-unknown suffix:
  // the old global-pairing edge at sample 3 is no longer emitted as trusted.
  const unaligned = extractEdges({
    bytes: Uint8Array.from([0, 0, 0, 0, 1, 0, 0, 0]),
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, reason: 'bad-frame' }],
  });
  assert.deepEqual(unaligned.value.edges, []);
  assert.equal(unaligned.value.complete, false);
  assert.ok(unaligned.value.completenessReasons.includes('phase-unknown'));
  assert.equal(unaligned.value.phaseUnknown, true);
  assert.deepEqual(unaligned.value.gapRanges.map((gap) => [gap.startSample, gap.endSample, gap.aligned, gap.phase]), [
    [1, 4, false, 'unknown'],
  ]);
  assert.equal(unaligned.value.precision, 'partial');

  // Explicit verified frame-start anchor re-pairs from the first post-break
  // byte; channel 8 sees the re-paired 0x0100 -> 0x0000 falling edge at 2.
  const anchored = extractEdges({
    bytes: Uint8Array.from([0, 0, 0, 0, 1, 0, 0, 0]),
    width: LA_WIDTH_16,
    channels: [8],
    breaks: [{
      offsetBytes: 3,
      reason: 'bad-frame',
      anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 },
    }],
  });
  assert.deepEqual(anchored.value.edges.map((entry) => [entry.sampleIndex, entry.direction]), [[2, 'falling']]);
  assert.equal(anchored.value.complete, false);
  assert.ok(!anchored.value.completenessReasons.includes('phase-unknown'));
  assert.equal(anchored.value.phaseUnknown, false);
  assert.equal(anchored.value.gapRanges[0].phase, 'known');
  assert.equal(anchored.value.gapRanges[0].phaseSource, 'frame-start-verified');
});

test('16-bit odd trailing byte yields complete:false with non-empty truncated reason', () => {
  const odd = measureChannels({
    bytes: Uint8Array.from([0, 1, 0]),
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
  });
  assert.equal(odd.ok, true, JSON.stringify(odd));
  assert.equal(odd.value.complete, false);
  assert.equal(odd.value.truncated, true);
  assert.equal(odd.value.truncatedBytes, 1);
  assert.ok(odd.value.completeness.reasons.includes('truncated'));
  assert.ok(odd.value.incompleteReasons.length > 0);
  assert.ok(odd.value.incompleteReasons.includes('truncated'));
  assert.equal(odd.value.channels[0].complete, false);
  assert.ok(odd.value.channels[0].incompleteReasons.includes('truncated'));

  const edges = extractEdges({
    bytes: Uint8Array.from([0, 1, 0]),
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
  });
  assert.equal(edges.value.complete, false);
  assert.equal(edges.value.truncatedBytes, 1);
  assert.ok(edges.value.incompleteReasons.includes('truncated'));

  const incomplete = measureChannels({
    bytes: Uint8Array.from([0, 0]),
    width: 8,
    channels: [0],
    complete: false,
  });
  assert.equal(incomplete.value.complete, false);
  assert.ok(incomplete.value.incompleteReasons.includes('capture-incomplete'));
});

/* ─────────────────────── item349: 16-bit byte phase model ─────────────────────── */

const PHASE_TRUE_SAMPLES = [
  0x0000, 0x0000, 0x0000, 0x0101, 0x0001, 0x0101,
  0x0000, 0x0100, 0x0001, 0x0101, 0x0001, 0x0000,
];

function phaseFixture() {
  const trueBytes = Uint8Array.from(PHASE_TRUE_SAMPLES.flatMap((sample) => [sample & 0xff, (sample >>> 8) & 0xff]));
  // Receive S0 (2 bytes) + S1 low byte (1 byte), lose S1 high byte (1 byte,
  // odd loss), then receive S2..S11 starting on a true sample boundary.
  const received23 = new Uint8Array(23);
  received23.set(trueBytes.subarray(0, 3), 0);
  received23.set(trueBytes.subarray(4), 3);
  const received24 = new Uint8Array(24);
  received24.set(received23, 0);
  received24[23] = 0x00;
  // Even-loss control: lose true bytes 3 and 4 (2 bytes), receive true 5..23.
  const evenLost = new Uint8Array(22);
  evenLost.set(trueBytes.subarray(0, 3), 0);
  evenLost.set(trueBytes.subarray(5), 3);
  return { trueBytes, received23, received24, evenLost };
}

function compactPulseStats(message) {
  return {
    complete: message.value.complete,
    precision: message.value.precision,
    reasons: message.value.completenessReasons,
    phase: message.value.phase,
    phaseUnknown: message.value.phaseUnknown,
    gaps: message.value.gapRanges,
    segments: message.value.segments,
    channels: message.value.channels.map((channel) => ({
      channel: channel.channel,
      complete: channel.complete,
      reasons: channel.incompleteReasons,
      edges: channel.edgeCount,
      rising: channel.risingCount,
      falling: channel.fallingCount,
      highCount: channel.pulseWidth.high.count,
      highMin: channel.pulseWidth.high.minSamples,
      highMax: channel.pulseWidth.high.maxSamples,
      lowCount: channel.pulseWidth.low.count,
      periodCount: channel.period.count,
      dutyCount: channel.dutyCycle.count,
    })),
  };
}

test('item349 23-byte counterexample: unproven 16-bit break quarantines the suffix, never emits phantom 4x1 / 1x3 pulses', () => {
  const { received23 } = phaseFixture();
  const measured = measureChannels({
    bytes: received23,
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: 'seq-gap' }],
  });
  assert.equal(measured.ok, true, JSON.stringify(measured));
  const summary = compactPulseStats(measured);
  assert.equal(summary.complete, false);
  assert.ok(summary.reasons.includes('seq-gap'));
  assert.ok(summary.reasons.includes('phase-unknown'));
  assert.ok(summary.reasons.includes('truncated'));
  assert.equal(summary.phase, 'unknown');
  assert.equal(summary.phaseUnknown, true);
  assert.notEqual(summary.precision, 'sample');
  assert.equal(summary.gaps.length, 1);
  assert.equal(summary.gaps[0].startSample, 1);
  assert.equal(summary.gaps[0].endSample, 11);
  assert.equal(summary.gaps[0].phase, 'unknown');
  assert.equal(summary.gaps[0].phaseUnknown, true);
  assert.ok(summary.gaps[0].reasons.includes('phase-unknown'));
  assert.deepEqual(summary.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
  ]);
  const ch0 = summary.channels.find((channel) => channel.channel === 0);
  const ch8 = summary.channels.find((channel) => channel.channel === 8);
  assert.equal(ch0.complete, false);
  assert.ok(ch0.reasons.includes('phase-unknown'));
  // True oracle is ch0 2 x width 3 and ch8 4 x width 1; the old mis-paired
  // output was ch0 4 x width 1 and ch8 1 x width 3. Neither may be reported.
  assert.equal(ch0.edges, 0);
  assert.equal(ch0.highCount, 0);
  assert.equal(ch0.highMin, null);
  assert.equal(ch0.highMax, null);
  assert.equal(ch0.lowCount, 0);
  assert.equal(ch0.periodCount, 0);
  assert.equal(ch0.dutyCount, 0);
  const rawCh0 = measured.value.channels.find((channel) => channel.channel === 0);
  assert.notEqual(rawCh0.pulseWidth.high.precision, 'sample');
  assert.notEqual(rawCh0.period.precision, 'sample');
  assert.notEqual(rawCh0.dutyCycle.precision, 'sample');
  assert.equal(ch8.complete, false);
  assert.ok(ch8.reasons.includes('phase-unknown'));
  assert.equal(ch8.edges, 0);
  assert.equal(ch8.highCount, 0);
  assert.equal(ch8.highMin, null);
  assert.equal(ch8.highMax, null);
  assert.equal(ch8.lowCount, 0);
  assert.equal(ch8.periodCount, 0);
  assert.equal(ch8.dutyCount, 0);

  const edges = extractEdges({
    bytes: received23,
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: 'seq-gap' }],
    limit: 100,
  });
  assert.equal(edges.ok, true, JSON.stringify(edges));
  assert.equal(edges.value.complete, false);
  assert.ok(edges.value.completenessReasons.includes('phase-unknown'));
  assert.ok(edges.value.incompleteReasons.includes('phase-unknown'));
  assert.equal(edges.value.phaseUnknown, true);
  assert.equal(edges.value.phase, 'unknown');
  assert.notEqual(edges.value.precision, 'sample');
  assert.deepEqual(edges.value.edges, []);
  assert.equal(edges.value.edgeCount, 0);
  assert.equal(edges.value.phaseUnknownRanges.length, 1);
  assert.equal(edges.value.phaseUnknownRanges[0].phase, 'unknown');
  assert.equal(edges.value.gapRanges[0].phaseUnknown, true);

  // bad-frame gets the same phase-unknown verdict and the same suppressed stats.
  const badFrame = measureChannels({
    bytes: received23,
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: 'bad-frame' }],
  });
  const badSummary = compactPulseStats(badFrame);
  assert.equal(badSummary.phaseUnknown, true);
  assert.ok(badSummary.reasons.includes('bad-frame'));
  assert.ok(badSummary.reasons.includes('phase-unknown'));
  assert.deepEqual(badSummary.channels.map((channel) => channel.highCount), [0, 0]);
  assert.deepEqual(badSummary.channels.map((channel) => channel.edges), [0, 0]);
});

test('item349 break-reason classification matrix: every unproven 16-bit break reason fails closed identically', () => {
  const { received23 } = phaseFixture();
  const reasons = [
    'seq-gap', 'bad-frame', 'bad-magic', 'bad-length',
    'bad-header-crc', 'short-frame', 'resync', 'custom-loss',
  ];
  const baseline = new Set();
  for (const reason of reasons) {
    const measured = measureChannels({
      bytes: received23,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: [{ offsetBytes: 3, reason }],
    });
    const summary = compactPulseStats(measured);
    assert.equal(summary.complete, false, reason);
    assert.ok(summary.reasons.includes(reason), reason);
    assert.ok(summary.reasons.includes('phase-unknown'), reason);
    assert.equal(summary.phaseUnknown, true, reason);
    assert.equal(summary.gaps[0].phase, 'unknown', reason);
    assert.equal(summary.gaps[0].phaseUnknown, true, reason);
    assert.deepEqual(summary.segments.map((segment) => segment.endSample), [1], reason);
    assert.deepEqual(summary.channels.map((channel) => channel.highCount), [0, 0], reason);
    assert.deepEqual(summary.channels.map((channel) => channel.edges), [0, 0], reason);
    const edges = extractEdges({
      bytes: received23,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: [{ offsetBytes: 3, reason }],
      limit: 100,
    });
    assert.equal(edges.value.complete, false, reason);
    assert.ok(edges.value.completenessReasons.includes('phase-unknown'), reason);
    assert.deepEqual(edges.value.edges, [], reason);
    const signature = JSON.stringify({
      complete: summary.complete,
      phaseUnknown: summary.phaseUnknown,
      high: summary.channels.map((channel) => channel.highCount),
      edges: summary.channels.map((channel) => channel.edges),
      segments: summary.segments.map((segment) => [segment.startSample, segment.endSample]),
    });
    if (baseline.size === 0) baseline.add(signature);
    else assert.equal(baseline.has(signature), true, `${reason}: ${signature}`);
  }
});

test('item349 explicit lostByteCount / frame-start anchor reanchor 16-bit pairing; unproven even loss stays unknown', () => {
  const { received23, evenLost } = phaseFixture();
  for (const proof of [
    { lostByteCount: 1 },
    { lostBytes: 1 },
    { lostByteCount: 1, lostBytes: 1 },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
  ]) {
    const measured = measureChannels({
      bytes: received23,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: [{ offsetBytes: 3, reason: 'seq-gap', ...proof }],
    });
    const summary = compactPulseStats(measured);
    assert.equal(summary.phaseUnknown, false, JSON.stringify(proof));
    assert.ok(!summary.reasons.includes('phase-unknown'), JSON.stringify(proof));
    assert.equal(summary.phase, 'known');
    assert.equal(summary.precision, 'sample');
    assert.equal(summary.gaps[0].phase, 'known');
    assert.equal(summary.gaps[0].phaseUnknown, false);
    assert.equal(summary.gaps[0].postPhase, 0);
    assert.deepEqual(summary.segments, [
      { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
      { startSample: 1, endSample: 11, sampleCount: 10, phase: 'known', phaseUnknown: false },
    ]);
    const ch0 = summary.channels.find((channel) => channel.channel === 0);
    const ch8 = summary.channels.find((channel) => channel.channel === 8);
    assert.equal(ch0.edges, 4);
    assert.equal(ch0.rising, 2);
    assert.equal(ch0.falling, 2);
    assert.equal(ch0.highCount, 2);
    assert.equal(ch0.highMin, 3);
    assert.equal(ch0.highMax, 3);
    assert.equal(ch0.lowCount, 1);
    assert.equal(ch0.periodCount, 1);
    assert.equal(ch0.dutyCount, 1);
    assert.equal(ch8.edges, 8);
    assert.equal(ch8.rising, 4);
    assert.equal(ch8.falling, 4);
    assert.equal(ch8.highCount, 4);
    assert.equal(ch8.highMin, 1);
    assert.equal(ch8.highMax, 1);
    assert.equal(ch8.lowCount, 3);
    assert.equal(ch8.periodCount, 3);
    assert.equal(ch8.dutyCount, 3);
    assert.equal(ch0.complete, false);
    assert.equal(ch8.complete, false);
  }

  // Explicit even lost-byte count: offsetBytes 3 + lost 2 => postPhase 1, the
  // first received post byte is an orphan high byte and is skipped; pairing
  // resumes at the next low byte and matches the S3..S11 oracle.
  const evenMeasured = measureChannels({
    bytes: evenLost,
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: 'seq-gap', lostByteCount: 2 }],
  });
  const evenSummary = compactPulseStats(evenMeasured);
  assert.equal(evenSummary.phaseUnknown, false);
  assert.equal(evenSummary.gaps[0].phase, 'known');
  assert.equal(evenSummary.gaps[0].phaseSource, 'lost-byte-count');
  assert.equal(evenSummary.gaps[0].postPhase, 1);
  assert.equal(evenSummary.gaps[0].lostByteCount, 2);
  assert.deepEqual(evenSummary.gaps.map((gap) => [gap.startSample, gap.endSample]), [[1, 2]]);
  assert.deepEqual(evenSummary.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
    { startSample: 2, endSample: 11, sampleCount: 9, phase: 'known', phaseUnknown: false },
  ]);
  const evenOracle = measureChannels({
    bytes: Uint8Array.from(PHASE_TRUE_SAMPLES.slice(3).flatMap((sample) => [sample & 0xff, (sample >>> 8) & 0xff])),
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
  });
  const compareStats = (actual, expected) => {
    for (const key of ['edgeCount', 'risingCount', 'fallingCount']) {
      assert.equal(actual[key], expected[key], key);
    }
    for (const stat of ['pulseWidth', 'period', 'dutyCycle']) {
      // Duty cycle has no nested high/low.
      const paths = stat === 'pulseWidth'
        ? [[stat, 'high'], [stat, 'low']]
        : [[stat]];
      for (const path of paths) {
        const a = path.reduce((value, key) => value[key], actual);
        const b = path.reduce((value, key) => value[key], expected);
        assert.equal(a.count, b.count, `${path.join('.')}.count`);
        assert.equal(a.firstSamples ?? a.first ?? null, b.firstSamples ?? b.first ?? null, `${path.join('.')}.first`);
        assert.equal(a.minSamples ?? a.min ?? null, b.minSamples ?? b.min ?? null, `${path.join('.')}.min`);
        assert.equal(a.maxSamples ?? a.max ?? null, b.maxSamples ?? b.max ?? null, `${path.join('.')}.max`);
      }
    }
  };
  compareStats(evenMeasured.value.channels[0], evenOracle.value.channels[0]);
  compareStats(evenMeasured.value.channels[1], evenOracle.value.channels[1]);

  // Same observed input with an objectively even 2-byte loss but no explicit
  // proof must stay conservatively phase-unknown (no guessing).
  const evenUnproven = measureChannels({
    bytes: evenLost,
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: 'seq-gap' }],
  });
  const evenUnprovenSummary = compactPulseStats(evenUnproven);
  assert.equal(evenUnprovenSummary.phaseUnknown, true);
  assert.ok(evenUnprovenSummary.reasons.includes('phase-unknown'));
  assert.deepEqual(evenUnprovenSummary.segments.map((segment) => segment.endSample), [1]);
  assert.deepEqual(evenUnprovenSummary.channels.map((channel) => channel.highCount), [0, 0]);
  assert.deepEqual(evenUnprovenSummary.channels.map((channel) => channel.edges), [0, 0]);

  // Non-structural, malformed, contradictory or unsafe "proofs" never count:
  // every one fails closed with only the trusted prefix measured.
  const invalidProofs = [
    { aligned: true },
    { lostByteCount: '1' },
    { lostBytes: 1.5 },
    { lostByteCount: -1 },
    { lostByteCount: -1, lostBytes: 1 },
    { lostBytes: -1, lostByteCount: 1 },
    { lostByteCount: null },
    { lostByteCount: 2, lostBytes: 1 },
    { lostByteCount: 1, lostBytes: 2 },
    { lostByteCount: 1e308 },
    { lostBytes: 1e308 },
    { lostByteCount: 9007199254740993 },
    { lostByteParity: 'even' },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 }, lostByteCount: 2 },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 }, lostByteCount: 1 },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 }, lostBytes: 0 },
    // Anchor requires the exact payloadOffsetBytes:0 field.
    { anchor: { kind: 'frame-start-verified' } },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 1 } },
    { anchor: 'true' },
    { anchor: null },
    { anchor: { kind: 'unknown-frame' } },
  ];
  for (const invalid of invalidProofs) {
    const label = JSON.stringify(invalid);
    const measured = measureChannels({
      bytes: received23,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: [{ offsetBytes: 3, reason: 'seq-gap', ...invalid }],
    });
    assert.equal(measured.value.phaseUnknown, true, label);
    assert.equal(measured.value.complete, false, label);
    assert.notEqual(measured.value.precision, 'sample', label);
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
    assert.deepEqual(
      measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
      [[0, 1]],
      label,
    );
    assert.deepEqual(measured.value.channels.map((channel) => channel.pulseWidth.high.count), [0, 0], label);
    assert.deepEqual(measured.value.channels.map((channel) => channel.edgeCount), [0, 0], label);
  }

  // A proof is only valid on a break reason that can account for lost
  // samples; parser resync/framing reasons and arbitrary labels reject it.
  for (const reason of ['bad-header-crc', 'resync', 'bad-magic', 'bad-length', 'short-frame', 'custom-loss', 'discontinuity']) {
    for (const proof of [
      { lostByteCount: 1 },
      { lostBytes: 1 },
      { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
    ]) {
      const label = `${reason}:${JSON.stringify(proof)}`;
      const measured = measureChannels({
        bytes: received23,
        width: LA_WIDTH_16,
        channels: [0, 8],
        complete: true,
        breaks: [{ offsetBytes: 3, reason, ...proof }],
      });
      assert.equal(measured.value.phaseUnknown, true, label);
      assert.equal(measured.value.complete, false, label);
      assert.notEqual(measured.value.precision, 'sample', label);
      assert.ok(measured.value.completenessReasons.includes(reason), label);
      assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
      assert.deepEqual(
        measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
        [[0, 1]],
        label,
      );
      assert.deepEqual(measured.value.channels.map((channel) => channel.pulseWidth.high.count), [0, 0], label);
      assert.deepEqual(measured.value.channels.map((channel) => channel.edgeCount), [0, 0], label);
    }
  }

  // Proof-eligible reasons keep accepting valid structural proofs.
  for (const reason of ['seq-gap', 'bad-frame']) {
    for (const proof of [
      { lostByteCount: 1 },
      { lostByteCount: 1, lostBytes: 1 },
      { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
    ]) {
      const label = `${reason}:${JSON.stringify(proof)}`;
      const measured = measureChannels({
        bytes: received23,
        width: LA_WIDTH_16,
        channels: [0, 8],
        complete: true,
        breaks: [{ offsetBytes: 3, reason, ...proof }],
      });
      assert.equal(measured.value.phaseUnknown, false, label);
      assert.equal(measured.value.precision, 'sample', label);
      assert.equal(measured.value.channels.find((channel) => channel.channel === 0).pulseWidth.high.count, 2, label);
      assert.equal(measured.value.channels.find((channel) => channel.channel === 8).pulseWidth.high.count, 4, label);
    }
  }
});

test('item349 strict proof validation at every entry point: normalize, describe, build runs and break stores', () => {
  // Same-offset conflicting proofs collapse to phase-unknown without leaking
  // either proof value.
  for (const rawBreaks of [
    [{ offsetBytes: 3, reason: 'seq-gap', lostByteCount: 2 }, { offsetBytes: 3, reason: 'bad-frame', lostBytes: 1 }],
    [{ offsetBytes: 3, reason: 'seq-gap', lostByteCount: 2 }, { offsetBytes: 3, reason: 'bad-frame', anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } }],
    [{ offsetBytes: 3, reason: 'seq-gap', lostByteCount: 2, lostBytes: 1 }],
    [{ offsetBytes: 3, reason: 'seq-gap', lostByteCount: 1, lostBytes: 2 }],
  ]) {
    const label = JSON.stringify(rawBreaks);
    const normalized = normalizeBreakOffsets(rawBreaks, { width: LA_WIDTH_16 });
    assert.equal(normalized.length, 1, label);
    assert.equal(normalized[0].phase, 'unknown', label);
    assert.equal(normalized[0].phaseUnknown, true, label);
    assert.equal(normalized[0].anchor, undefined, label);
    assert.equal(normalized[0].lostByteCount, undefined, label);
    assert.equal(normalized[0].proofInvalid, undefined, label);
    assert.ok(normalized[0].reasons.includes('phase-unknown'), label);
    const described = describeBreakPhases(rawBreaks, { width: LA_WIDTH_16 });
    assert.equal(described[0].phase, 'unknown', label);
    assert.equal(described[0].phaseUnknown, true, label);
    assert.equal(described[0].anchor, undefined, label);
    assert.equal(described[0].lostByteCount, undefined, label);
    assert.ok(described[0].reasons.includes('phase-unknown'), label);
  }

  // A consistent same-offset pair keeps the shared proof.
  const consistent = normalizeBreakOffsets([
    { offsetBytes: 3, reason: 'seq-gap', lostByteCount: 1 },
    { offsetBytes: 3, reason: 'bad-frame', lostBytes: 1 },
  ], { width: LA_WIDTH_16 });
  assert.equal(consistent.length, 1);
  assert.equal(consistent[0].phase, 'known');
  assert.equal(consistent[0].phaseUnknown, false);
  assert.equal(consistent[0].lostByteCount, 1);

  // Bare phaseSource tokens are never trusted.
  const describedToken = describeBreakPhases(
    [{ offsetBytes: 3, reason: 'seq-gap', phaseSource: 'frame-start-verified' }],
    { width: LA_WIDTH_16 },
  );
  assert.equal(describedToken[0].phase, 'unknown');
  assert.equal(describedToken[0].phaseUnknown, true);
  assert.equal(describedToken[0].phaseSource, 'unproven');
  const runsToken = build16BitPhaseRuns({
    byteLength: 24,
    byteBase: 0,
    breaks: [{ offsetBytes: 3, phaseSource: 'frame-start-verified' }],
  });
  assert.deepEqual(runsToken.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
    [0, 3, true],
    [3, 24, false],
  ]);
  assert.equal(runsToken.runs[0].sampleCount, 1);
  assert.equal(runsToken.runs[1].sampleCount, 0);
  assert.equal(runsToken.breakInfos[0].phaseUnknown, true);

  // Direct build16BitPhaseRuns calls validate raw structured proofs with the
  // same strict rules (exact anchor, safe counts, proof-eligible reasons).
  for (const entry of [
    { offsetBytes: 3, anchor: { kind: 'frame-start-verified' } },
    { offsetBytes: 3, anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 1 } },
    { offsetBytes: 3, lostByteCount: 2, lostBytes: 1 },
    { offsetBytes: 3, lostByteCount: 1e308 },
    { offsetBytes: 3, anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 }, lostByteCount: 2 },
  ]) {
    const label = JSON.stringify(entry);
    const raw = { ...entry, reason: 'seq-gap' };
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: [raw] });
    assert.equal(runs.runs[1].phaseKnown, false, label);
    assert.equal(runs.runs[1].sampleCount, 0, label);
    assert.equal(runs.breakInfos[0].phaseUnknown, true, label);
    const direct = measureChannels({
      bytes: new Uint8Array(24),
      width: LA_WIDTH_16,
      channels: [0],
      complete: true,
      breaks: [{ offsetBytes: 3, reason: 'seq-gap', ...entry }],
    });
    assert.equal(direct.value.phaseUnknown, true, label);
    assert.notEqual(direct.value.precision, 'sample', label);
  }
  const runsValid = build16BitPhaseRuns({
    byteLength: 24,
    byteBase: 0,
    breaks: [
      { offsetBytes: 3, reason: 'seq-gap', lostByteCount: 1 },
      { offsetBytes: 9, reason: 'bad-frame', anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
    ],
  });
  assert.deepEqual(runsValid.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
    [0, 3, true],
    [3, 9, true],
    [9, 24, true],
  ]);
  assert.equal(runsValid.runs[2].phaseAtStart, 0);
  assert.equal(runsValid.runs[2].alignStartByte, 9);

  // Break store meta validation: invalid or contradictory meta never leaks a
  // proof; same-offset merges poison conflicts and overflow terminalizes.
  for (const meta of [
    { lostByteCount: 2, lostBytes: 1 },
    { lostByteCount: -1, lostBytes: 1 },
    { lostByteCount: 1e308 },
    { lostByteCount: 9007199254740993 },
    { anchor: { kind: 'frame-start-verified' } },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 1 } },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 }, lostByteCount: 2 },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 }, lostByteCount: 1 },
  ]) {
    const label = JSON.stringify(meta);
    const store = createBurstStore({ maxBytes: 64 });
    store.addBreak(3, 'seq-gap', meta);
    const listed = store.breaks();
    assert.equal(listed.length, 1, label);
    assert.equal(listed[0].anchor, undefined, label);
    assert.equal(listed[0].lostByteCount, undefined, label);
    assert.equal(describeBreakPhases(listed, { width: LA_WIDTH_16 })[0].phaseUnknown, true, label);
  }
  for (const reason of ['bad-header-crc', 'resync', 'bad-magic', 'bad-length', 'short-frame', 'custom-loss']) {
    const store = createBurstStore({ maxBytes: 64 });
    store.addBreak(3, reason, { lostByteCount: 1 });
    const listed = store.breaks();
    assert.equal(listed[0].lostByteCount, undefined, reason);
    assert.equal(listed[0].anchor, undefined, reason);
    assert.equal(describeBreakPhases(listed, { width: LA_WIDTH_16 })[0].phaseUnknown, true, reason);
  }
  const mergeConflict = createBreakTracker();
  mergeConflict.add(3, 'seq-gap', { lostByteCount: 2 });
  mergeConflict.add(3, 'seq-gap', { lostByteCount: 1 });
  assert.equal(mergeConflict.list()[0].lostByteCount, undefined);
  assert.equal(describeBreakPhases(mergeConflict.list(), { width: LA_WIDTH_16 })[0].phaseUnknown, true);
  const anchorLostConflict = createBurstStore({ maxBytes: 64 });
  anchorLostConflict.addBreak(3, 'seq-gap', { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } });
  anchorLostConflict.addBreak(3, 'seq-gap', { lostByteCount: 1 });
  assert.equal(anchorLostConflict.breaks()[0].anchor, undefined);
  assert.equal(anchorLostConflict.breaks()[0].lostByteCount, undefined);
  assert.equal(describeBreakPhases(anchorLostConflict.breaks(), { width: LA_WIDTH_16 })[0].phaseUnknown, true);
  // Reasons merged onto a proof invalidate it (resync cannot share a proof).
  const reasonPoison = createBurstStore({ maxBytes: 64 });
  reasonPoison.addBreak(3, 'seq-gap', { lostByteCount: 1 });
  reasonPoison.addBreak(3, 'resync');
  assert.equal(reasonPoison.breaks()[0].lostByteCount, undefined);
  assert.equal(describeBreakPhases(reasonPoison.breaks(), { width: LA_WIDTH_16 })[0].phaseUnknown, true);
  // A later malformed proof at the same offset poisons an earlier valid one.
  const latePoison = createBurstStore({ maxBytes: 64 });
  latePoison.addBreak(3, 'seq-gap', { lostByteCount: 1 });
  latePoison.addBreak(3, 'seq-gap', { lostByteCount: 2, lostBytes: 1 });
  assert.equal(latePoison.breaks()[0].lostByteCount, undefined);
  assert.equal(describeBreakPhases(latePoison.breaks(), { width: LA_WIDTH_16 })[0].phaseUnknown, true);
});

test('item349 overflow sentinel is unconditionally terminal and cannot be downgraded or reanchored', () => {
  const bytes = new Uint8Array(24);
  const overflowProofs = [
    { taintToEnd: false },
    { taintToEnd: false, anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
    { taintToEnd: false, lostByteCount: 2 },
    { taintToEnd: false, lostByteCount: 1 },
    { taintToEnd: false, lostByteCount: 2, anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
  ];
  for (const extra of overflowProofs) {
    const label = JSON.stringify(extra);
    const measured = measureChannels({
      bytes,
      width: LA_WIDTH_16,
      channels: [0],
      complete: true,
      breaks: [{ offsetBytes: 3, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, ...extra }],
    });
    assert.equal(measured.value.phaseUnknown, true, label);
    assert.equal(measured.value.complete, false, label);
    assert.equal(measured.value.precision, 'partial', label);
    assert.ok(measured.value.completenessReasons.includes(BREAK_TABLE_OVERFLOW_REASON), label);
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
    assert.deepEqual(
      measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
      [[0, 1]],
      label,
    );
    assert.equal(measured.value.channels[0].edgeCount, 0, label);
    assert.equal(measured.value.channels[0].pulseWidth.high.count, 0, label);
    assert.equal(measured.value.channels[0].precision, 'partial', label);
    assert.equal(measured.value.breaks[0].overflow, true, label);
    assert.equal(measured.value.breaks[0].taintToEnd, true, label);
    assert.equal(measured.value.breaks[0].phase, 'unknown', label);
    assert.equal(measured.value.breaks[0].anchor, undefined, label);
    assert.equal(measured.value.breaks[0].lostByteCount, undefined, label);

    const edges = extractEdges({
      bytes,
      width: LA_WIDTH_16,
      channels: [0],
      complete: true,
      breaks: [{ offsetBytes: 3, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, ...extra }],
      limit: 100,
    });
    assert.equal(edges.value.phaseUnknown, true, label);
    assert.equal(edges.value.complete, false, label);
    assert.ok(edges.value.completenessReasons.includes('phase-unknown'), label);
    assert.deepEqual(edges.value.edges, [], label);
    assert.notEqual(edges.value.precision, 'sample', label);

    const normalized = normalizeBreakOffsets(
      [{ offsetBytes: 3, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, ...extra }],
      { width: LA_WIDTH_16 },
    );
    assert.equal(normalized[0].overflow, true, label);
    assert.equal(normalized[0].taintToEnd, true, label);
    assert.equal(normalized[0].phaseUnknown, true, label);
    assert.equal(normalized[0].anchor, undefined, label);
    assert.equal(normalized[0].lostByteCount, undefined, label);

    const described = describeBreakPhases(
      [{ offsetBytes: 3, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, ...extra }],
      { width: LA_WIDTH_16 },
    );
    assert.equal(described[0].phase, 'unknown', label);
    assert.equal(described[0].phaseUnknown, true, label);
    assert.equal(described[0].phaseSource, 'break-table-overflow', label);
    assert.ok(described[0].reasons.includes('phase-unknown'), label);

    const runs = build16BitPhaseRuns({
      byteLength: 24,
      byteBase: 0,
      breaks: [{ offsetBytes: 3, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, ...extra }],
    });
    assert.equal(runs.runs[1].phaseKnown, false, label);
    assert.equal(runs.runs[1].sampleCount, 0, label);
    assert.equal(runs.breakInfos[0].phaseUnknown, true, label);
  }

  // overflow:true wins even when only the overflow flag (with an eligible
  // reason) is present; later anchor/lost breaks stay terminal.
  const flagOnly = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: [
      { offsetBytes: 3, reason: 'seq-gap', overflow: true, taintToEnd: false, anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
      { offsetBytes: 12, reason: 'seq-gap', lostByteCount: 1 },
      { offsetBytes: 16, reason: 'seq-gap', anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
    ],
  });
  assert.equal(flagOnly.value.phaseUnknown, true);
  assert.ok(flagOnly.value.completenessReasons.includes('phase-unknown'));
  assert.deepEqual(
    flagOnly.value.segments.map((segment) => [segment.startSample, segment.endSample]),
    [[0, 1]],
  );
  assert.equal(flagOnly.value.channels[0].edgeCount, 0);
  assert.equal(flagOnly.value.channels[0].pulseWidth.high.count, 0);
  assert.equal(flagOnly.value.breaks[0].overflow, true);
  assert.equal(flagOnly.value.breaks[1].phase, 'unknown');
  assert.equal(flagOnly.value.breaks[2].phase, 'unknown');

  // Store overflow creation ignores taintToEnd:false and strips proof fields.
  const store = createBurstStore({ maxBytes: 64 });
  store.addBreak(3, [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap'], {
    overflow: true,
    taintToEnd: false,
    anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 },
    lostByteCount: 2,
  });
  const listed = store.breaks();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].overflow, true);
  assert.equal(listed[0].taintToEnd, true);
  assert.equal(listed[0].anchor, undefined);
  assert.equal(listed[0].lostByteCount, undefined);
  assert.deepEqual(listed[0].reasons, [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap']);
  const storeMeasured = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: listed,
  });
  assert.equal(storeMeasured.value.phaseUnknown, true);
  assert.ok(storeMeasured.value.completenessReasons.includes('phase-unknown'));
  assert.deepEqual(
    storeMeasured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
    [[0, 1]],
  );

  // Normal taintToEnd:true overflow behavior is unchanged.
  const normal = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, taintToEnd: true }],
  });
  assert.equal(normal.value.phaseUnknown, true);
  assert.deepEqual(
    normal.value.segments.map((segment) => [segment.startSample, segment.endSample]),
    [[0, 1]],
  );
  assert.ok(normal.value.completenessReasons.includes('phase-unknown'));
});

test('item349 after-break even-length buffer windows and cursors inherit phase-unknown contamination', () => {
  const { received24 } = phaseFixture();
  const base = {
    bytes: received24,
    width: LA_WIDTH_16,
    channels: [0, 8],
    complete: true,
    breaks: [{ offsetBytes: 3, reason: 'seq-gap' }],
  };
  const full = measureChannels(base);
  assert.equal(full.value.complete, false);
  assert.ok(full.value.completenessReasons.includes('phase-unknown'));
  assert.equal(full.value.gapRanges[0].endSample, 12);
  assert.equal(full.value.phaseUnknown, true);

  const window = measureChannels({ ...base, offsetSamples: 2, sampleCount: 8 });
  assert.equal(window.value.complete, false);
  assert.equal(window.value.complete === true && window.value.completenessReasons.length === 0, false);
  assert.ok(window.value.completenessReasons.includes('phase-unknown'));
  assert.ok(window.value.completeness.breakCount >= 1);
  assert.equal(window.value.phaseUnknown, true);
  assert.equal(window.value.phase, 'unknown');
  assert.notEqual(window.value.precision, 'sample');
  assert.deepEqual(window.value.segments, []);
  assert.equal(window.value.gapRanges.length, 1);
  assert.equal(window.value.gapRanges[0].phaseUnknown, true);
  for (const channel of window.value.channels) {
    assert.equal(channel.complete, false);
    assert.equal(channel.edgeCount, 0);
    assert.equal(channel.pulseWidth.high.count, 0);
    assert.equal(channel.pulseWidth.high.minSamples, null);
    assert.equal(channel.pulseWidth.high.precision, 'unavailable');
  }
  const windowEdges = extractEdges({ ...base, offsetSamples: 2, sampleCount: 8, limit: 100 });
  assert.equal(windowEdges.value.complete, false);
  assert.ok(windowEdges.value.completenessReasons.includes('phase-unknown'));
  assert.notEqual(windowEdges.value.completenessReasons.length, 0);
  assert.equal(windowEdges.value.phaseUnknown, true);
  assert.notEqual(windowEdges.value.precision, 'sample');
  assert.deepEqual(windowEdges.value.edges, []);
  assert.ok(windowEdges.value.phaseUnknownRanges.length >= 1);

  // Cursor pagination: trusted prefix edges are emitted, later pages still
  // carry phase-unknown, and a cursor starting inside the tainted suffix
  // produces no edges with complete:false.
  const prefixBytes = Uint8Array.from([
    0x00, 0x00, // 0x0000
    0x01, 0x00, // 0x0001 -> ch0 rising at sample 1
    0x00, 0x00, // 0x0000 -> ch0 falling at sample 2
    0xaa, 0xbb, 0xcc, 0xdd, // phase-unknown suffix
  ]);
  const cursorBase = {
    bytes: prefixBytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: [{ offsetBytes: 6, reason: 'seq-gap' }],
  };
  const page1 = extractEdges({ ...cursorBase, limit: 1 });
  assert.equal(page1.ok, true, JSON.stringify(page1));
  assert.equal(page1.value.complete, false);
  assert.ok(page1.value.completenessReasons.includes('phase-unknown'));
  assert.deepEqual(page1.value.edges.map((edge) => [edge.sampleIndex, edge.direction]), [[1, 'rising']]);
  assert.equal(page1.value.hasMore, true);
  assert.notEqual(page1.value.nextCursor, null);
  const page2 = extractEdges({ ...cursorBase, cursor: page1.value.nextCursor, limit: 10 });
  assert.equal(page2.ok, true, JSON.stringify(page2));
  assert.equal(page2.value.complete, false);
  assert.ok(page2.value.completenessReasons.includes('phase-unknown'));
  assert.deepEqual(page2.value.edges.map((edge) => [edge.sampleIndex, edge.direction]), [[2, 'falling']]);
  assert.equal(page2.value.hasMore, false);
  const taintedCursor = encodeEdgeCursor(3, 0, { channels: [0] });
  const taintedPage = extractEdges({ ...cursorBase, cursor: taintedCursor, limit: 10 });
  assert.equal(taintedPage.ok, true, JSON.stringify(taintedPage));
  assert.equal(taintedPage.value.complete, false);
  assert.ok(taintedPage.value.completenessReasons.includes('phase-unknown'));
  assert.equal(taintedPage.value.phaseUnknown, true);
  assert.deepEqual(taintedPage.value.edges, []);
  assert.equal(taintedPage.value.precision, 'unavailable');
});

test('item349 break-table overflow sentinel integrates with ordinary phase-unknown taint, earliest pollution and cross-store copy', () => {
  // Store-level proof metadata is carried only for exact structural proofs.
  const store = createBurstStore({ maxBytes: 64 });
  store.addBreak(2, 'seq-gap', { lostByteCount: 2 });
  store.addBreak(4, 'bad-frame', { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } });
  store.addBreak(6, 'resync', { aligned: true, lostByteCount: '2', anchor: 'true' });
  const listed = store.breaks();
  assert.equal(listed[0].lostByteCount, 2);
  assert.deepEqual(listed[1].anchor, { kind: 'frame-start-verified', payloadOffsetBytes: 0 });
  assert.equal(listed[2].lostByteCount, undefined);
  assert.equal(listed[2].anchor, undefined);

  // Cross-store copy preserves proofs and the overflow sentinel's earliest
  // dropped offset / droppedBreaks merge semantics.
  const source = createBreakTracker({ maxBreaks: 2 });
  source.add(0, 'seq-gap');
  source.add(2, 'bad-frame', { lostByteCount: 2 });
  assert.equal(source.add(4, 'resync'), null);
  const sourceList = source.list();
  assert.equal(sourceList.length, 3);
  assert.equal(sourceList[1].lostByteCount, 2);
  assert.deepEqual(sourceList[2], {
    offsetBytes: 4,
    reason: BREAK_TABLE_OVERFLOW_REASON,
    reasons: [BREAK_TABLE_OVERFLOW_REASON, 'resync'],
    overflow: true,
    taintToEnd: true,
    droppedBreaks: 1,
  });
  const target = createBreakTracker({ maxBreaks: 2 });
  for (const entry of sourceList) target.add(entry.offsetBytes, entry.reasons, entry);
  assert.deepEqual(target.list(), sourceList);
  assert.equal(target.stats().breaksDropped, 1);
  assert.equal(target.stats().firstDroppedOffsetBytes, 4);

  // Earliest pollution: an ordinary unproven break at byte 2 taints the
  // suffix even though a later overflow sentinel would start at byte 6.
  const bytes = new Uint8Array(16);
  const combined = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: [
      { offsetBytes: 2, reason: 'seq-gap' },
      {
        offsetBytes: 6,
        reason: BREAK_TABLE_OVERFLOW_REASON,
        reasons: [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap'],
        overflow: true,
        taintToEnd: true,
        droppedBreaks: 3,
      },
    ],
  });
  const combinedSummary = compactPulseStats(combined);
  assert.equal(combinedSummary.complete, false);
  assert.ok(combinedSummary.reasons.includes('phase-unknown'));
  assert.ok(combinedSummary.reasons.includes(BREAK_TABLE_OVERFLOW_REASON));
  assert.deepEqual(combinedSummary.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1, phase: 'known', phaseUnknown: false },
  ]);
  assert.equal(combinedSummary.gaps.length, 2);
  assert.equal(combinedSummary.gaps[0].phaseUnknown, true);
  assert.equal(combinedSummary.gaps[0].startSample, 1);
  const overflowGap = combinedSummary.gaps.find((gap) => gap.overflow === true);
  assert.ok(overflowGap);
  assert.equal(overflowGap.taintToEnd, true);
  assert.equal(overflowGap.phaseUnknown, true);
  assert.equal(overflowGap.droppedBreaks, 3);
  assert.equal(overflowGap.endSample, 8);

  // 16-bit overflow sentinel copied through the break tracker stays fail-closed.
  const copiedBytes = new Uint8Array(16);
  const copiedBreaks = target.list();
  const copied = measureChannels({
    bytes: copiedBytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: copiedBreaks,
  });
  assert.equal(copied.value.complete, false);
  assert.ok(copied.value.completenessReasons.includes('phase-unknown'));
  assert.ok(copied.value.completenessReasons.includes(BREAK_TABLE_OVERFLOW_REASON));
  assert.ok(copied.value.phaseUnknownRanges.length > 0);

  // Once the overflow sentinel taints to end, a later anchor cannot untaint it.
  const terminal = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    complete: true,
    breaks: [
      { offsetBytes: 2, reason: BREAK_TABLE_OVERFLOW_REASON, overflow: true, taintToEnd: true, droppedBreaks: 1 },
      { offsetBytes: 6, reason: 'seq-gap', anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 0 } },
    ],
  });
  assert.equal(terminal.value.phaseUnknown, true);
  assert.ok(terminal.value.completenessReasons.includes('phase-unknown'));
  assert.deepEqual(terminal.value.segments.map((segment) => [segment.startSample, segment.endSample]), [[0, 1]]);
});

test('item349 round2 same-offset conflicting proofs poison build16BitPhaseRuns and out-of-order break stores', () => {
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  const conflictSets = [
    {
      label: 'two lost counts at offset 3',
      breaks: [
        { offsetBytes: 3, reason: 'seq-gap', lostByteCount: 2 },
        { offsetBytes: 3, reason: 'bad-frame', lostBytes: 1 },
      ],
    },
    {
      label: 'anchor and lost at offset 3',
      breaks: [
        { offsetBytes: 3, reason: 'seq-gap', anchor: anchor0 },
        { offsetBytes: 3, reason: 'bad-frame', lostByteCount: 1 },
      ],
    },
    {
      label: 'invalid alias proof after anchor at offset 3',
      breaks: [
        { offsetBytes: 3, reason: 'seq-gap', anchor: anchor0 },
        { offsetBytes: 3, reason: 'seq-gap', lostByteCount: 2, lostBytes: 1 },
      ],
    },
  ];
  for (const { label, breaks } of conflictSets) {
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 24, false],
    ], label);
    assert.equal(runs.runs[0].sampleCount, 1, label);
    assert.equal(runs.runs[1].sampleCount, 0, label);
    assert.equal(runs.runs[1].firstAbsoluteSample, null, label);
    assert.equal(runs.breakInfos.length, 1, label);
    assert.equal(runs.breakInfos[0].phaseUnknown, true, label);
    assert.equal(runs.breakInfos[0].entry.phaseUnknown, true, label);
    assert.equal(runs.breakInfos[0].entry.anchor, undefined, label);
    assert.equal(runs.breakInfos[0].entry.lostByteCount, undefined, label);
    // normalize and describe agree with the direct build.
    assert.equal(normalizeBreakOffsets(breaks, { width: LA_WIDTH_16 })[0].phase, 'unknown', label);
    assert.equal(normalizeBreakOffsets(breaks, { width: LA_WIDTH_16 })[0].phaseUnknown, true, label);
    assert.equal(describeBreakPhases(breaks, { width: LA_WIDTH_16 })[0].phaseUnknown, true, label);
    // measure fails closed on the same raw conflict set.
    const measured = measureChannels({
      bytes: new Uint8Array(24),
      width: LA_WIDTH_16,
      channels: [0],
      complete: true,
      breaks,
    });
    assert.equal(measured.value.phaseUnknown, true, label);
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
    assert.notEqual(measured.value.precision, 'sample', label);
    assert.deepEqual(
      measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
      [[0, 1]],
      label,
    );
    assert.equal(measured.value.channels[0].edgeCount, 0, label);
    assert.equal(measured.value.channels[0].pulseWidth.high.count, 0, label);
  }

  // Consistent same-offset duplicate proofs still merge into one known run,
  // and input order does not matter.
  for (const order of ['sorted', 'reverse']) {
    const breaks = [
      { offsetBytes: 3, reason: 'seq-gap', lostByteCount: 1 },
      { offsetBytes: 9, reason: 'bad-frame', anchor: anchor0 },
    ];
    if (order === 'reverse') breaks.reverse();
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 9, true],
      [9, 24, true],
    ], order);
    assert.equal(runs.breakInfos.length, 2, order);
  }
  const duplicateSame = build16BitPhaseRuns({
    byteLength: 24,
    byteBase: 0,
    breaks: [
      { offsetBytes: 3, reason: 'seq-gap', lostByteCount: 1 },
      { offsetBytes: 3, reason: 'bad-frame', lostBytes: 1 },
    ],
  });
  assert.deepEqual(duplicateSame.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
    [0, 3, true],
    [3, 24, true],
  ]);
  assert.equal(duplicateSame.runs[1].sampleCount, 10);
  assert.equal(duplicateSame.breakInfos.length, 1);
  assert.equal(duplicateSame.breakInfos[0].phaseUnknown, false);
  assert.equal(duplicateSame.breakInfos[0].entry.lostByteCount, 1);

  const openStore = (kind) => {
    if (kind === 'tracker') {
      const tracker = createBreakTracker();
      return {
        add: (offset, reasons, meta) => tracker.add(offset, reasons, meta),
        list: () => tracker.list(),
      };
    }
    const store = kind === 'burst'
      ? createBurstStore({ maxBytes: 64 })
      : createStreamRing({ capacityBytes: 64, sampleBytes: 2 });
    return {
      add: (offset, reasons, meta) => store.addBreak(offset, reasons, meta),
      list: () => store.breaks(),
    };
  };

  // Out-of-order writes 10, 3, 10 with conflicting proofs at offset 10 merge
  // onto one offset-keyed entry and poison the suffix in every store kind.
  for (const kind of ['tracker', 'burst', 'stream']) {
    const api = openStore(kind);
    assert.notEqual(api.add(10, 'seq-gap', { lostByteCount: 2 }), null, kind);
    assert.notEqual(api.add(3, 'seq-gap', { lostByteCount: 1 }), null, kind);
    const merged = api.add(10, 'seq-gap', { lostByteCount: 1 });
    assert.notEqual(merged, null, kind);
    const list = api.list();
    assert.deepEqual(list.map((entry) => entry.offsetBytes), [3, 10], kind);
    assert.equal(list[0].lostByteCount, 1, kind);
    assert.equal(list[1].lostByteCount, undefined, kind);
    assert.equal(list[1].anchor, undefined, kind);
    const described = describeBreakPhases(list, { width: LA_WIDTH_16 });
    assert.equal(described[0].phase, 'known', kind);
    assert.equal(described[1].phase, 'unknown', kind);
    assert.equal(described[1].phaseUnknown, true, kind);
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: list });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 10, true],
      [10, 24, false],
    ], kind);
    assert.equal(runs.breakInfos.length, 2, kind);
    assert.equal(runs.breakInfos[1].bufferByte, 10, kind);
    assert.equal(runs.breakInfos[1].phaseUnknown, true, kind);
    const measured = measureChannels({
      bytes: new Uint8Array(24),
      width: LA_WIDTH_16,
      channels: [0],
      complete: true,
      breaks: list,
    });
    assert.equal(measured.value.phaseUnknown, true, kind);
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'), kind);
    assert.deepEqual(
      measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
      [[0, 1], [1, 4]],
      kind,
    );
  }

  // A consistent out-of-order duplicate (same lost count) stays known.
  {
    const api = openStore('tracker');
    api.add(10, 'seq-gap', { lostByteCount: 1 });
    api.add(3, 'seq-gap', { lostByteCount: 1 });
    api.add(10, 'seq-gap', { lostByteCount: 1 });
    const list = api.list();
    assert.deepEqual(list.map((entry) => entry.offsetBytes), [3, 10]);
    assert.equal(list[1].lostByteCount, 1);
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: list });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 10, true],
      [10, 24, true],
    ]);
  }

  // Copying an out-of-order conflict table across stores preserves the poison.
  const source = createBreakTracker();
  source.add(10, 'seq-gap', { lostByteCount: 2 });
  source.add(3, 'seq-gap', { lostByteCount: 1 });
  source.add(10, 'seq-gap', { lostByteCount: 1 });
  const sourceList = source.list();
  assert.deepEqual(sourceList.map((entry) => entry.offsetBytes), [3, 10]);
  const targetBurst = createBurstStore({ maxBytes: 64 });
  const targetTracker = createBreakTracker();
  for (const entry of sourceList) {
    targetBurst.addBreak(entry.offsetBytes, entry.reasons, entry);
    targetTracker.add(entry.offsetBytes, entry.reasons, entry);
  }
  assert.deepEqual(targetBurst.breaks(), sourceList);
  assert.deepEqual(targetTracker.list(), sourceList);
  for (const list of [targetBurst.breaks(), targetTracker.list()]) {
    assert.equal(describeBreakPhases(list, { width: LA_WIDTH_16 })[1].phaseUnknown, true);
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: list });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 10, true],
      [10, 24, false],
    ]);
  }

  // Overflow wins over a same-offset conflict regardless of write order.
  {
    const conflictThenOverflow = createBreakTracker();
    conflictThenOverflow.add(10, 'seq-gap', { lostByteCount: 2 });
    conflictThenOverflow.add(3, 'seq-gap', { lostByteCount: 1 });
    conflictThenOverflow.add(10, 'seq-gap', { lostByteCount: 1 });
    conflictThenOverflow.add(10, [BREAK_TABLE_OVERFLOW_REASON], { overflow: true, taintToEnd: false, anchor: anchor0 });
    const list = conflictThenOverflow.list();
    assert.deepEqual(list.map((entry) => entry.offsetBytes), [3, 10]);
    assert.equal(list[1].overflow, true);
    assert.equal(list[1].taintToEnd, true);
    assert.equal(list[1].anchor, undefined);
    assert.equal(list[1].lostByteCount, undefined);
    const described = describeBreakPhases(list, { width: LA_WIDTH_16 });
    assert.equal(described[1].phase, 'unknown');
    assert.equal(described[1].phaseUnknown, true);
    assert.equal(described[1].phaseSource, 'break-table-overflow');
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: list });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 10, true],
      [10, 24, false],
    ]);

    const overflowThenConflict = createBreakTracker();
    overflowThenConflict.add(10, [BREAK_TABLE_OVERFLOW_REASON], { overflow: true, taintToEnd: false });
    overflowThenConflict.add(10, 'seq-gap', { lostByteCount: 2 });
    overflowThenConflict.add(10, 'seq-gap', { lostByteCount: 1 });
    overflowThenConflict.add(12, 'seq-gap', { anchor: anchor0 });
    const overflowList = overflowThenConflict.list();
    assert.deepEqual(overflowList.map((entry) => entry.offsetBytes), [10, 12]);
    assert.equal(overflowList[0].overflow, true);
    assert.equal(overflowList[0].taintToEnd, true);
    assert.equal(overflowList[0].lostByteCount, undefined);
    assert.equal(overflowList[0].anchor, undefined);
    const overflowRuns = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: overflowList });
    assert.deepEqual(overflowRuns.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 10, true],
      [10, 12, false],
      [12, 24, false],
    ]);
    assert.deepEqual(overflowRuns.breakInfos.map((info) => info.phaseUnknown), [true, true]);
  }

  // Multiple out-of-order breaks sort canonically through the shared table.
  {
    const mixed = createBreakTracker();
    mixed.add(12, 'bad-frame', { anchor: anchor0 });
    mixed.add(3, 'seq-gap', { lostByteCount: 1 });
    mixed.add(10, 'seq-gap', { lostByteCount: 2 });
    mixed.add(10, 'seq-gap', { lostByteCount: 1 });
    const mixedList = mixed.list();
    assert.deepEqual(mixedList.map((entry) => entry.offsetBytes), [3, 10, 12]);
    const mixedRuns = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: mixedList });
    assert.deepEqual(mixedRuns.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 10, true],
      [10, 12, false],
      [12, 24, true],
    ]);
    assert.equal(mixedRuns.runs[3].alignStartByte, 12);
    assert.deepEqual(mixedRuns.breakInfos.map((info) => info.phaseUnknown), [false, true, false]);
  }
});

test('item349 conflict poison exported from break stores survives copy, later same-offset proofs and re-export', () => {
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  const bytes24 = new Uint8Array(24);
  bytes24.fill(0x5a, 10);
  const openStore = (kind) => {
    if (kind === 'tracker') {
      const tracker = createBreakTracker();
      return {
        add: (offset, reasons, meta) => tracker.add(offset, reasons, meta),
        list: () => tracker.list(),
      };
    }
    const store = kind === 'burst'
      ? createBurstStore({ maxBytes: 64 })
      : createStreamRing({ capacityBytes: 64, sampleBytes: 2 });
    return {
      add: (offset, reasons, meta) => store.addBreak(offset, reasons, meta),
      list: () => store.breaks(),
    };
  };
  const assertPoisoned = (list, label) => {
    assert.equal(list.length, 1, label);
    assert.equal(list[0].offsetBytes, 10, label);
    assert.equal(list[0].proofInvalid, true, label);
    assert.equal(list[0].anchor, undefined, label);
    assert.equal(list[0].lostByteCount, undefined, label);
    const described = describeBreakPhases(list, { width: LA_WIDTH_16 });
    assert.equal(described[0].phase, 'unknown', label);
    assert.equal(described[0].phaseUnknown, true, label);
    assert.equal(described[0].phaseSource, 'unproven', label);
    assert.equal(described[0].anchor, undefined, label);
    assert.equal(described[0].lostByteCount, undefined, label);
    assert.deepEqual(described[0].reasons, ['phase-unknown'], label);
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: list });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 10, true],
      [10, 24, false],
    ], label);
    assert.equal(runs.runs[0].sampleCount, 5, label);
    assert.equal(runs.runs[1].sampleCount, 0, label);
    assert.equal(runs.breakInfos.length, 1, label);
    assert.equal(runs.breakInfos[0].phaseUnknown, true, label);
    const measured = measureChannels({
      bytes: bytes24,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: list,
    });
    assert.equal(measured.ok, true, JSON.stringify(measured));
    assert.equal(measured.value.phaseUnknown, true, label);
    assert.equal(measured.value.complete, false, label);
    assert.notEqual(measured.value.precision, 'sample', label);
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
    assert.deepEqual(
      measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
      [[0, 5]],
      label,
    );
    for (const channel of measured.value.channels) {
      assert.equal(channel.edgeCount, 0, label);
      assert.equal(channel.pulseWidth.high.count, 0, label);
      assert.notEqual(channel.precision, 'sample', label);
    }
    const edges = extractEdges({
      bytes: bytes24,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: list,
      limit: 100,
    });
    assert.equal(edges.ok, true, JSON.stringify(edges));
    assert.equal(edges.value.phaseUnknown, true, label);
    assert.notEqual(edges.value.precision, 'sample', label);
    assert.ok(edges.value.completenessReasons.includes('phase-unknown'), label);
    assert.deepEqual(edges.value.edges, [], label);
  };

  const proofVariants = [
    ['lostByteCount', { lostByteCount: 1 }],
    ['lostBytes', { lostBytes: 1 }],
    ['anchor', { anchor: anchor0 }],
  ];

  for (const sourceKind of ['tracker', 'burst', 'stream']) {
    const source = openStore(sourceKind);
    assert.notEqual(source.add(10, 'seq-gap', { lostByteCount: 2 }), null, sourceKind);
    assert.notEqual(source.add(10, 'seq-gap', { lostByteCount: 1 }), null, sourceKind);
    const exported = source.list();
    assert.equal(exported.length, 1, sourceKind);
    assert.equal(exported[0].proofInvalid, true, sourceKind);
    assert.equal(exported[0].anchor, undefined, sourceKind);
    assert.equal(exported[0].lostByteCount, undefined, sourceKind);

    for (const [proofLabel, proof] of proofVariants) {
      for (const targetKind of ['tracker', 'burst', 'stream']) {
        const label = `${sourceKind}->${targetKind}:${proofLabel}`;
        const target = openStore(targetKind);
        for (const entry of exported) target.add(entry.offsetBytes, entry.reasons, entry);
        target.add(10, 'seq-gap', proof);
        const once = target.list();
        assertPoisoned(once, `${label}:after-proof`);

        // Re-export the poisoned entry, copy it into a third store and write
        // another same-offset proof there; the poison must not wear off.
        const third = openStore(targetKind === 'tracker' ? 'burst' : 'tracker');
        for (const entry of once) third.add(entry.offsetBytes, entry.reasons, entry);
        third.add(10, 'seq-gap', proof);
        const twice = third.list();
        assertPoisoned(twice, `${label}:after-second-copy`);
        assertPoisoned(JSON.parse(JSON.stringify(twice)), `${label}:json-roundtrip`);
      }
    }

    // Copying the poison onto a store that already holds a valid proof still
    // poisons it, and a later valid proof cannot clear it.
    const seeded = openStore('tracker');
    seeded.add(10, 'seq-gap', { lostByteCount: 1 });
    for (const entry of exported) seeded.add(entry.offsetBytes, entry.reasons, entry);
    seeded.add(10, 'seq-gap', { lostByteCount: 1 });
    assertPoisoned(seeded.list(), `${sourceKind}->seeded`);

    // A forged caller-supplied proof cannot override the exported marker.
    const forged = openStore('burst');
    for (const entry of exported) forged.add(entry.offsetBytes, entry.reasons, { ...entry, ...proofVariants[0][1] });
    assertPoisoned(forged.list(), `${sourceKind}->forged-proof`);

    // Two copies in a row before any later proof still poison the final store.
    const hop1 = openStore('tracker');
    for (const entry of exported) hop1.add(entry.offsetBytes, entry.reasons, entry);
    const hop2 = openStore('stream');
    for (const entry of hop1.list()) hop2.add(entry.offsetBytes, entry.reasons, entry);
    hop2.add(10, 'seq-gap', { lostByteCount: 1 });
    assertPoisoned(hop2.list(), `${sourceKind}:double-copy-before-proof`);
  }

  // Direct analysis entry points reject the sticky marker with or without a
  // caller-supplied proof.
  for (const forgedEntry of [
    { offsetBytes: 10, reason: 'seq-gap', reasons: ['seq-gap'], proofInvalid: true },
    { offsetBytes: 10, reason: 'seq-gap', reasons: ['seq-gap'], proofInvalid: true, lostByteCount: 1 },
    { offsetBytes: 10, reason: 'seq-gap', reasons: ['seq-gap'], proofInvalid: true, anchor: anchor0 },
    { offsetBytes: 10, reason: 'bad-frame', reasons: ['bad-frame'], proofInvalid: true, lostBytes: 1, anchor: anchor0 },
  ]) {
    const label = JSON.stringify(forgedEntry);
    assert.equal(describeBreakPhases([forgedEntry], { width: LA_WIDTH_16 })[0].phaseUnknown, true, label);
    assert.equal(normalizeBreakOffsets([forgedEntry], { width: LA_WIDTH_16 })[0].phaseUnknown, true, label);
    const runs = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: [forgedEntry] });
    assert.deepEqual(runs.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 10, true],
      [10, 24, false],
    ], label);
    assert.equal(runs.runs[1].sampleCount, 0, label);
    const measured = measureChannels({
      bytes: bytes24,
      width: LA_WIDTH_16,
      channels: [0, 8],
      complete: true,
      breaks: [forgedEntry],
    });
    assert.equal(measured.value.phaseUnknown, true, label);
    assert.equal(measured.value.complete, false, label);
    assert.notEqual(measured.value.precision, 'sample', label);
  }

  // Positive controls: ordinary unproven breaks and single valid proofs are
  // not permanently poisoned by copying, and overflow stays terminal.
  {
    const unprovenSource = openStore('tracker');
    unprovenSource.add(10, 'seq-gap');
    const unprovenExport = unprovenSource.list();
    assert.equal(unprovenExport[0].proofInvalid, undefined);
    const unprovenTarget = openStore('stream');
    for (const entry of unprovenExport) unprovenTarget.add(entry.offsetBytes, entry.reasons, entry);
    assert.equal(describeBreakPhases(unprovenTarget.list(), { width: LA_WIDTH_16 })[0].phaseUnknown, true);
    unprovenTarget.add(10, 'seq-gap', { lostByteCount: 1 });
    const unprovenRuns = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: unprovenTarget.list() });
    assert.deepEqual(unprovenRuns.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 10, true],
      [10, 24, true],
    ]);

    const validSource = openStore('burst');
    validSource.add(10, 'seq-gap', { lostByteCount: 1 });
    const validExport = validSource.list();
    assert.equal(validExport[0].proofInvalid, undefined);
    assert.equal(validExport[0].lostByteCount, 1);
    const validTarget = openStore('tracker');
    for (const entry of validExport) validTarget.add(entry.offsetBytes, entry.reasons, entry);
    validTarget.add(10, 'seq-gap', { lostBytes: 1 });
    const validRuns = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: validTarget.list() });
    assert.deepEqual(validRuns.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 10, true],
      [10, 24, true],
    ]);

    const overflowSource = openStore('tracker');
    overflowSource.add(3, [BREAK_TABLE_OVERFLOW_REASON], { overflow: true, taintToEnd: false });
    const overflowExport = overflowSource.list();
    assert.equal(overflowExport[0].proofInvalid, undefined);
    const overflowTarget = openStore('burst');
    for (const entry of overflowExport) overflowTarget.add(entry.offsetBytes, entry.reasons, entry);
    overflowTarget.add(3, 'seq-gap', { anchor: anchor0 });
    const overflowRuns = build16BitPhaseRuns({ byteLength: 24, byteBase: 0, breaks: overflowTarget.list() });
    assert.deepEqual(overflowRuns.runs.map((run) => [run.startByte, run.endByte, run.phaseKnown]), [
      [0, 3, true],
      [3, 24, false],
    ]);
    assert.equal(describeBreakPhases(overflowTarget.list(), { width: LA_WIDTH_16 })[0].phaseSource, 'break-table-overflow');
  }
});
