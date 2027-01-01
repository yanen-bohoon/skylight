import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeCaptureCycles,
  buildIntegrity,
  buildTimeAxis,
  extractEdges,
  getRateInfo,
  measureChannels,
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
  const continuous = measureChannels({ bytes, width: LA_WIDTH_16, channels: [0] });
  assert.equal(continuous.value.channels[0].pulseWidth.high.firstSamples, 2);

  const aligned = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 4, reason: 'seq-gap' }],
  });
  assert.deepEqual(aligned.value.gapRanges.map((gap) => [gap.startSample, gap.endSample]), [[2, 2]]);
  assert.deepEqual(aligned.value.segments, [
    { startSample: 0, endSample: 2, sampleCount: 2 },
    { startSample: 2, endSample: 4, sampleCount: 2 },
  ]);
  assert.equal(aligned.value.channels[0].pulseWidth.high.count, 0);

  const unaligned = measureChannels({
    bytes,
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, reason: 'bad-frame' }],
  });
  assert.equal(unaligned.value.gapRanges[0].aligned, false);
  assert.deepEqual(unaligned.value.gapRanges.map((gap) => [gap.startSample, gap.endSample]), [[1, 2]]);
  assert.deepEqual(unaligned.value.segments, [
    { startSample: 0, endSample: 1, sampleCount: 1 },
    { startSample: 2, endSample: 4, sampleCount: 2 },
  ]);
  assert.equal(unaligned.value.channels[0].pulseWidth.high.count, 0);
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

  // 16-bit unaligned break excludes the straddling sample and its cross-gap edge.
  const unaligned = extractEdges({
    bytes: Uint8Array.from([0, 0, 0, 0, 1, 0, 0, 0]),
    width: LA_WIDTH_16,
    channels: [0],
    breaks: [{ offsetBytes: 3, reason: 'bad-frame' }],
  });
  assert.deepEqual(unaligned.value.edges.map((entry) => entry.sampleIndex), [3]);
  assert.equal(unaligned.value.complete, false);
  assert.deepEqual(unaligned.value.gapRanges.map((gap) => [gap.startSample, gap.endSample, gap.aligned]), [
    [1, 2, false],
  ]);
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
