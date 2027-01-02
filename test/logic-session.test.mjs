import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogicSession } from '../host/logic-session.js';
import { normalizeLogicDevice } from '../host/logic-sky-adapter.js';
import { encodeLaStatus, encodeSkylFrame, encodeSky1Response } from '../host/logic-codec.js';
import {
  LA_STATE,
  LA_STAT_FLAGS,
  LOGIC_ERROR_CODES,
  SKY_OPCODES,
  SKY_STATUS,
  encodeEdgeCursor,
} from '../host/logic-contract.js';
import {
  createFakeProbeTransport,
  fixtureBytes,
  sampleDevice,
} from './logic-test-helpers.mjs';
import {
  BREAK_TABLE_OVERFLOW_REASON,
  MAX_STORE_BREAKS,
  createBreakTracker,
  createStreamRing,
} from '../host/logic-stream.js';
import { build16BitPhaseRuns } from '../host/logic-analysis.js';

const CONFIG_8 = { width: 8, clkSrc: 1, sampleCount: 64 };

async function makeSession(fakeOptions = {}, sessionOptions = {}) {
  const fake = createFakeProbeTransport(fakeOptions);
  const normalized = normalizeLogicDevice(sampleDevice());
  assert.equal(normalized.ok, true);
  const session = new LogicSession({
    sessionId: 'test-session',
    device: normalized.device,
    transport: fake.transport,
    readPollMs: 2,
    ...sessionOptions,
  });
  const opened = await session.initialize();
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return { fake, session };
}

test('open handshake sends HELLO, CAPABILITIES, STATUS and exposes firmware/caps/control status', async () => {
  const { fake, session } = await makeSession();
  try {
    assert.deepEqual(fake.requests.map((r) => r.opcode), [SKY_OPCODES.HELLO, SKY_OPCODES.CAPABILITIES, SKY_OPCODES.STATUS]);
    assert.equal(session.linkState, 'open');
    assert.equal(session.captureState, 'idle');
    assert.equal(session.firmware.features, 7);
    assert.equal(session.capabilities.maxControlPayload, 4096);
    assert.equal(session.controlStatus.accepted, 3);
    assert.equal(session.snapshot().deviceRef, 'skylight-probe:0123456789ABCDEF01234567');
    assert.equal(session.snapshot().endpoints.length, 2);
  } finally {
    await session.close();
  }
});

test('every START re-sends a full CONFIG immediately before START_BURST/START_STREAM', async () => {
  const { fake, session } = await makeSession();
  try {
    const first = await session.startBurst({ config: CONFIG_8 });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.value.complete, true);
    assert.equal(first.value.integrity.ok, true);
    assert.equal(first.value.sampleCount, 64);
    const stream = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 32 } });
    assert.equal(stream.ok, true, JSON.stringify(stream));
    const opcodes = fake.requests.map((r) => r.opcode);
    assert.deepEqual(opcodes, [
      SKY_OPCODES.HELLO, SKY_OPCODES.CAPABILITIES, SKY_OPCODES.STATUS,
      SKY_OPCODES.LA_CONFIG, SKY_OPCODES.LA_START_BURST, SKY_OPCODES.LA_READ_BURST,
      SKY_OPCODES.LA_CONFIG, SKY_OPCODES.LA_START_STREAM,
    ]);
    assert.notEqual(fake.requests[3].seq, fake.requests[6].seq);
    assert.equal(fake.requests[3].payload.length, 20);
    assert.equal(fake.requests[6].payload.length, 20);
  } finally {
    await session.close();
  }
});

test('short burst capture is readable with complete:false and explicit truncation integrity reason', async () => {
  const { session } = await makeSession({ sampleData: Uint8Array.from(fixtureBytes(40)) });
  try {
    const result = await session.startBurst({ config: CONFIG_8 });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.complete, false);
    assert.equal(result.value.bytesCaptured, 40);
    assert.equal(result.value.bytesReceived, 40);
    assert.equal(result.value.integrity.ok, false);
    assert.ok(result.value.integrity.reasons.includes('truncated'));
    assert.equal(result.value.integrity.truncatedBytes, 24);
    const page = session.readSamples({ limit: 100 });
    assert.equal(page.ok, true);
    assert.equal(page.value.sampleCount, 40);
    assert.equal(page.value.complete, false);
    assert.equal(page.value.final, true);
  } finally {
    await session.close();
  }
});

test('16-bit burst reads LE samples and exposes odd captured-byte truncation', async () => {
  const { session } = await makeSession({ sampleData: Uint8Array.from(fixtureBytes(15)) });
  try {
    const result = await session.startBurst({ config: { width: 16, clkSrc: 1, sampleCount: 8 } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.width, 16);
    assert.equal(result.value.complete, false);
    assert.ok(result.value.integrity.reasons.includes('truncated'));
    assert.equal(result.value.integrity.truncatedBytes, 1);
    const page = session.readSamples({ limit: 16 });
    assert.equal(page.ok, true);
    assert.equal(page.value.sampleCount, 7);
    assert.equal(page.value.leftoverBytes, 1);
    assert.equal(page.value.eof, true);
    assert.equal(page.value.nextCursor, null);
    assert.equal(session.readSamples({ offsetBytes: 1, limit: 2 }).ok, false);
    assert.equal(session.readSamples({ offsetBytes: 1, limit: 2 }).error.details.reason, 'unaligned-16bit');
  } finally {
    await session.close();
  }
});

test('bad frames during READ_BURST are counted/isolated and never enter sample data', async () => {
  let injected = false;
  const { fake, session } = await makeSession({
    sampleData: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
    injectReadBurst(fakeApi) {
      if (injected) return;
      injected = true;
      const bad = encodeSkylFrame(0x7777, Uint8Array.from([0xaa, 0xbb, 0xcc]));
      bad[8] ^= 0xff; // header CRC fault
      fakeApi.transport.pushRaw(bad);
      fakeApi.transport.pushRaw(Uint8Array.from([0x01, 0x02, 0x03])); // stray garbage
    },
  });
  try {
    const result = await session.startBurst({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.complete, false);
    assert.equal(result.value.bytesReceived, 8);
    assert.ok(result.value.integrity.reasons.includes('bad-frame'));
    assert.ok(result.value.integrity.reasons.includes('bad-header-crc'));
    assert.ok(result.value.integrity.badFrames >= 1);
    assert.equal(result.value.breaks.length, 1);
    assert.equal(result.value.breaks[0].offsetBytes, 0);
    assert.ok(result.value.breaks[0].reasons.includes('bad-header-crc'));
    assert.ok(result.value.breaks[0].reasons.includes('resync'));
    const measured = session.measure({ channels: [0] });
    assert.equal(measured.ok, true, JSON.stringify(measured));
    assert.equal(measured.value.complete, false);
    assert.ok(measured.value.gapRanges.some((gap) => gap.startSample === 0 && gap.reasons.includes('bad-header-crc')));
    const page = session.readSamples({ limit: 64 });
    assert.equal(page.ok, true);
    assert.deepEqual(page.value.samples, [1, 2, 3, 4, 5, 6, 7, 8]);
  } finally {
    await session.close();
  }
});

test('burst collector overflow sentinel copies into the capture store with merged droppedBreaks and fail-closed measurement', async () => {
  const expectedDropped = 5;
  const gapCount = MAX_STORE_BREAKS + expectedDropped;
  const frameCount = gapCount + 1;
  const totalBytes = 16392; // 4-byte aligned; last frame carries the remaining 3 bytes
  const frames = [];
  let seq = 0x100;
  for (let index = 0; index < frameCount; index += 1) {
    const payloadLength = index === frameCount - 1 ? totalBytes - (frameCount - 1) : 1;
    frames.push(encodeSkylFrame(seq & 0xffff, new Uint8Array(payloadLength)));
    seq = (seq + 2) & 0xffff;
  }
  const encodedTotal = frames.reduce((sum, frame) => sum + frame.length, 0);
  const encoded = new Uint8Array(encodedTotal);
  let cursor = 0;
  for (const frame of frames) {
    encoded.set(frame, cursor);
    cursor += frame.length;
  }
  let injected = false;
  const { session } = await makeSession({
    sampleData: new Uint8Array(totalBytes),
    injectReadBurst(fakeApi) {
      if (injected) return;
      injected = true;
      fakeApi.transport.pushRaw(encoded);
    },
    corruptReadBurst() {
      return new Uint8Array(0);
    },
  });
  try {
    const result = await session.startBurst({
      config: { width: 8, clkSrc: 1, sampleCount: totalBytes },
    });
    assert.equal(result.ok, true, result.error ? JSON.stringify(result.error) : 'startBurst failed');
    const capture = result.value;
    assert.equal(capture.breaksDropped, expectedDropped);
    assert.equal(capture.breaksOverflow, true);
    assert.equal(capture.firstDroppedOffsetBytes, MAX_STORE_BREAKS + 1);
    assert.equal(capture.breaks.length, MAX_STORE_BREAKS + 1);
    const sentinel = capture.breaks.at(-1);
    assert.equal(sentinel.offsetBytes, MAX_STORE_BREAKS + 1);
    assert.equal(sentinel.reason, BREAK_TABLE_OVERFLOW_REASON);
    assert.deepEqual(sentinel.reasons, [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap']);
    assert.equal(sentinel.overflow, true);
    assert.equal(sentinel.taintToEnd, true);
    assert.equal(sentinel.droppedBreaks, expectedDropped);
    assert.equal(sentinel.reasons.filter((reason) => reason === BREAK_TABLE_OVERFLOW_REASON).length, 1);
    assert.equal(sentinel.reasons.filter((reason) => reason === 'seq-gap').length, 1);

    const measured = session.measure({ channels: [0] });
    assert.equal(measured.ok, true, measured.error ? JSON.stringify(measured.error) : 'measure failed');
    assert.equal(measured.value.complete, false);
    assert.ok(measured.value.completeness.reasons.includes(BREAK_TABLE_OVERFLOW_REASON));
    assert.ok(measured.value.completeness.reasons.includes('seq-gap'));
    const overflowGap = measured.value.gapRanges.find((gap) => gap.overflow === true);
    assert.ok(overflowGap, 'overflow sentinel gap range must be present');
    assert.equal(overflowGap.startSample, MAX_STORE_BREAKS + 1);
    assert.equal(overflowGap.endSample, totalBytes);
    assert.equal(overflowGap.taintToEnd, true);
    assert.equal(overflowGap.droppedBreaks, expectedDropped);
    assert.deepEqual(overflowGap.reasons, [BREAK_TABLE_OVERFLOW_REASON, 'seq-gap']);
    // The tainted suffix from the earliest dropped break onward is excluded
    // from measurement: no segment may cover samples >= firstDroppedOffset.
    assert.equal(
      measured.value.segments.every((segment) => segment.endSample <= MAX_STORE_BREAKS + 1),
      true,
    );
    assert.equal(measured.value.channels[0].complete, false);
  } finally {
    await session.close();
  }
});

test('stream capture: boundary seq gap and bounded host ring overwrite are conservative integrity failures', async () => {
  const { fake, session } = await makeSession({}, { ringCapacityBytes: 8 });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.value.final, false);
    // Seq 10 then 12 (missing 11) with 4-byte payloads: 12 bytes into an 8-byte ring.
    fake.transport.pushRaw(encodeSkylFrame(10, Uint8Array.from([1, 2, 3, 4])));
    fake.transport.pushRaw(encodeSkylFrame(12, Uint8Array.from([5, 6, 7, 8])));
    fake.transport.pushRaw(encodeSkylFrame(13, Uint8Array.from([9, 10, 11, 12])));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.captureState, 'stream_stopped');
    assert.equal(stopped.value.complete, false);
    assert.ok(stopped.value.integrity.reasons.includes('seq-gap'));
    assert.ok(stopped.value.integrity.reasons.includes('host-ring-overwritten'));
    assert.equal(stopped.value.integrity.seqGaps, 1);
    assert.equal(stopped.value.integrity.hostRingOverwritten, 4);
    const oldRead = session.readSamples({ offsetBytes: 0, limit: 4 });
    assert.equal(oldRead.ok, false);
    assert.equal(oldRead.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(oldRead.executed, false);
    assert.equal(oldRead.outcome, 'not-executed');
    const samples = session.readSamples({ offsetBytes: 4, limit: 8 });
    assert.equal(samples.ok, true);
    assert.deepEqual(samples.value.samples, [5, 6, 7, 8, 9, 10, 11, 12]);
    const ringEdges = session.readEdges({ channels: [0], limit: 2 });
    assert.equal(ringEdges.ok, true, JSON.stringify(ringEdges));
    assert.equal(ringEdges.value.sampleBaseOffset, 4);
    assert.equal(ringEdges.value.oldestSampleOffset, 4);
    assert.equal(ringEdges.value.oldestOffset, 4);
    assert.equal(ringEdges.value.sampleStart, 4);
    assert.deepEqual(ringEdges.value.edges.map((edge) => edge.sampleIndex), [5, 6]);
    const oldEdges = session.readEdges({ channels: [0], offsetSamples: 0 });
    assert.equal(oldEdges.ok, false);
    assert.equal(oldEdges.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(oldEdges.error.details.reason, 'offset-too-old');
    assert.equal(oldEdges.error.details.oldestOffset, 4);
    assert.equal(oldEdges.executed, false);
    assert.equal(oldEdges.outcome, 'not-executed');
    const ringMeasure = session.measure({ channels: [0] });
    assert.equal(ringMeasure.ok, true, JSON.stringify(ringMeasure));
    assert.equal(ringMeasure.value.sampleStart, 4);
    assert.equal(ringMeasure.value.oldestSampleOffset, 4);
    assert.equal(ringMeasure.value.channels[0].lastEdgeSample, 11);
    const oldMeasure = session.measure({ channels: [0], offsetSamples: 0 });
    assert.equal(oldMeasure.ok, false);
    assert.equal(oldMeasure.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(oldMeasure.error.details.reason, 'offset-too-old');
    const events = session.readEvents({ afterCursor: 0, limit: 50 });
    assert.equal(events.ok, true);
    assert.ok(events.value.events.some((event) => event.type === 'host-ring-overwritten'));
    assert.ok(events.value.events.some((event) => event.type === 'seq-gap'));
  } finally {
    await session.close();
  }
});

test('odd ring head preserves 16-bit sample coordinates across reads, edges and measurements', async () => {
  const { fake, session } = await makeSession({}, { ringCapacityBytes: 8 });
  try {
    const started = await session.startStream({ config: { ...CONFIG_8, width: 16 } });
    assert.equal(started.ok, true);
    fake.emitStream(Uint8Array.of(9, 9, 9, 9, 0, 0, 1, 0, 0, 0, 1));
    await new Promise((resolve) => setImmediate(resolve));
    const read = session.readSamples({});
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.equal(read.value.oldestOffset, 3);
    assert.equal(read.value.sampleStart, 2);
    assert.deepEqual(read.value.samples, [0, 1, 0]);
    const edges = session.readEdges({ channels: [0], limit: 1 }).value;
    const measurement = session.measure({ channels: [0] }).value;
    for (const view of [edges, measurement]) {
      assert.equal(view.oldestSampleOffset, read.value.sampleStart);
      assert.equal(view.sampleStart, 2);
      assert.equal(view.sampleEnd, 5);
    }
    assert.deepEqual(edges.edges.map(e => e.sampleIndex), [3]);
    const next = session.readEdges({ channels: [0], cursor: edges.nextCursor }).value;
    assert.deepEqual(next.edges.map(e => e.sampleIndex), [4]);
    assert.equal(measurement.channels[0].lastEdgeSample, 4);
    assert.equal(session.measure({ channels: [0], offsetSamples: 1 }).error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
  } finally {
    await session.close();
  }
});

test('seq wrap 0xffff -> 0 is accepted without a false gap', async () => {
  const { fake, session } = await makeSession();
  try {
    await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    fake.transport.pushRaw(encodeSkylFrame(0xffff, Uint8Array.from([1, 2])));
    fake.transport.pushRaw(encodeSkylFrame(0x0000, Uint8Array.from([3, 4])));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.integrity.seqGaps, 0);
    assert.equal(stopped.value.complete, true);
    assert.equal(stopped.value.capture.bytesReceived, 4);
  } finally {
    await session.close();
  }
});

test('stream STOP keeps pumping SKYL frames that are drained before the STOP response', async () => {
  let drained = 0;
  const { fake, session } = await makeSession({
    onRequest({ opcode, fake: fakeApi }) {
      if (opcode === SKY_OPCODES.LA_STOP && drained === 0) {
        drained = 1;
        fakeApi.emitStream(fixtureBytes(100));
      }
      return false;
    },
  });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true);
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.complete, true);
    assert.equal(stopped.value.integrity.reasons.includes('truncated'), false);
    assert.equal(stopped.value.capture.bytesReceived, 100);
    assert.equal(stopped.value.integrity.bytes_captured, 100);
    assert.equal(stopped.value.integrity.stream_bytes_sent, 100);
    const samples = session.readSamples({ limit: 100 });
    assert.equal(samples.ok, true);
    assert.equal(samples.value.sampleCount, 100);
    assert.deepEqual(samples.value.samples, Array.from(fixtureBytes(100)));
  } finally {
    await session.close();
  }
});

test('stream defaults use a 1 MiB ring and 150 ms pump reads', async () => {
  assert.equal(createStreamRing().stats().capacityBytes, 1_048_576);
  const { transport } = createFakeProbeTransport();
  const read = transport.read;
  const polls = [];
  transport.read = (options) => {
    polls.push(options.timeoutMs);
    return read(options);
  };
  const session = new LogicSession({ sessionId: 'defaults', device: normalizeLogicDevice(sampleDevice()).device, transport });
  try {
    assert.equal((await session.initialize()).ok, true);
    assert.equal(polls[0], 150);
  } finally {
    await session.close();
  }
});

test('STOP lets an already split SKYL payload finish before sending the command', async () => {
  const { fake, session } = await makeSession();
  try {
    await session.startStream({ config: CONFIG_8 });
    const frame = encodeSkylFrame(0, fixtureBytes(500));
    fake.transport.pushRaw(frame.slice(0, 20));
    await new Promise((resolve) => setImmediate(resolve));
    setTimeout(() => fake.transport.pushRaw(frame.slice(20)), 10);
    const stopped = await session.stop();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.value.capture.bytesReceived, 500);
    assert.equal(stopped.value.integrity.shortFrames, 0);
    assert.deepEqual(session.readSamples({ limit: 500 }).value.samples, Array.from(fixtureBytes(500)));
  } finally {
    await session.close();
  }
});

test('STOP preserves a new partial frame when each pre-STOP read completes the previous one', async () => {
  const first = encodeSkylFrame(0, fixtureBytes(500));
  const second = encodeSkylFrame(1, fixtureBytes(500, 7));
  const { fake, session } = await makeSession({
    onRequest({ opcode, seq, fake }) {
      if (opcode !== SKY_OPCODES.LA_STOP) return false;
      fake.transport.pushRaw(second.slice(20));
      fake.emitControlRaw(opcode, seq, SKY_STATUS.OK, encodeLaStatus({
        ...fake.status, state: LA_STATE.STREAM_STOPPED, flags: LA_STAT_FLAGS.COMPLETE,
        samples_captured: 1000, bytes_captured: 1000, stream_bytes_sent: 1000, stream_chunks: 2,
      }));
      return true;
    },
  });
  try {
    await session.startStream({ config: CONFIG_8 });
    fake.transport.pushRaw(first.slice(0, 20));
    await new Promise((resolve) => setImmediate(resolve));
    const stopping = session.stop();
    setTimeout(() => fake.transport.pushRaw(Buffer.concat([first.slice(20), second.slice(0, 20)])), 10);
    const stopped = await stopping;
    assert.equal(stopped.value.complete, true);
    assert.equal(stopped.value.integrity.shortFrames, 0);
    assert.deepEqual(session.readSamples({ limit: 1000 }).value.samples, [...fixtureBytes(500), ...fixtureBytes(500, 7)]);
  } finally {
    await session.close();
  }
});

for (const winner of ['STOP', 'dirty STATUS reconciliation']) {
  test(`a draining STOP cannot finalize again after ${winner} and a new START`, async () => {
    let rejectFirst = winner !== 'STOP';
    let draining = false;
    const { fake, session } = await makeSession({
      onRequest({ opcode, seq, fake }) {
        if (opcode === SKY_OPCODES.LA_STOP && rejectFirst) {
          rejectFirst = false;
          fake.emitControlRaw(opcode, seq, SKY_STATUS.OK);
          return true;
        }
        if (opcode !== SKY_OPCODES.LA_STOP && opcode !== SKY_OPCODES.LA_STATUS) return false;
        const bytes = draining ? 0 : 500;
        draining = true;
        fake.emitControlRaw(opcode, seq, SKY_STATUS.OK, encodeLaStatus({
          ...fake.status, state: LA_STATE.STREAM_STOPPED, flags: LA_STAT_FLAGS.COMPLETE,
          samples_captured: bytes, bytes_captured: bytes, stream_bytes_sent: bytes, stream_chunks: bytes ? 1 : 0,
        }));
        return true;
      },
    });
    try {
      await session.startStream({ config: CONFIG_8 });
      if (rejectFirst) {
        assert.equal((await session.stop()).ok, false);
        assert.equal(session.dirty, true);
      }
      const oldStop = session.stop();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(draining, true);
      const settled = winner === 'STOP' ? await session.stop() : await session.queryStatus();
      assert.equal(settled.value.capture.final, true);
      const next = await session.startStream({ config: CONFIG_8 });
      assert.equal(next.ok, true);
      const frame = encodeSkylFrame(0, fixtureBytes(500));
      fake.transport.pushRaw(frame.slice(0, 20));
      const stale = await oldStop;
      assert.equal(session.captureState, 'streaming');
      assert.equal(session.snapshot().capture.captureId, next.value.captureId);
      fake.transport.pushRaw(frame.slice(20));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(session.readSamples({ limit: 500 }).value.samples, Array.from(fixtureBytes(500)));
      assert.equal(stale.error?.details.reason, 'stop-superseded');
    } finally {
      await session.close();
    }
  });
}

test('STOP bounds a missing tail and retains truncation and short-frame evidence', async () => {
  const { session } = await makeSession({
    onRequest({ opcode, seq, fake }) {
      if (opcode !== SKY_OPCODES.LA_STOP) return false;
      fake.emitControlRaw(opcode, seq, SKY_STATUS.OK, encodeLaStatus({
        ...fake.status, state: LA_STATE.STREAM_STOPPED, flags: LA_STAT_FLAGS.COMPLETE,
        samples_captured: 500, bytes_captured: 500, stream_bytes_sent: 500, stream_chunks: 1,
      }));
      setTimeout(() => fake.transport.pushRaw(encodeSkylFrame(0, fixtureBytes(500)).slice(0, 20)), 10);
      return true;
    },
  }, { stopTimeoutMs: 150 });
  try {
    await session.startStream({ config: CONFIG_8 });
    const stopped = await session.stop();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.value.complete, false);
    assert.equal(stopped.value.integrity.shortFrames, 1);
    assert.equal(stopped.value.integrity.truncatedBytes, 500);
    assert.ok(stopped.value.integrity.reasons.includes('truncated'));
  } finally {
    await session.close();
  }
});

test('STOP drains four delayed SKYL frames across reads and preserves DMA_ERR', async () => {
  const data = fixtureBytes(2000);
  for (const dma of [false, true]) {
    const { session } = await makeSession({
      onRequest({ opcode, seq, fake }) {
        if (opcode !== SKY_OPCODES.LA_STOP) return false;
        fake.emitControlRaw(opcode, seq, SKY_STATUS.OK, encodeLaStatus({
          ...fake.status, state: LA_STATE.STREAM_STOPPED,
          flags: LA_STAT_FLAGS.COMPLETE | (dma ? LA_STAT_FLAGS.DMA_ERR : 0),
          samples_captured: 2000, bytes_captured: 2000, stream_bytes_sent: 2000, stream_chunks: 4,
        }));
        setTimeout(() => {
          for (let i = 0; i < 3; i++) fake.emitSkylRaw(i, data.slice(i * 500, (i + 1) * 500));
          const last = encodeSkylFrame(3, data.slice(1500));
          fake.transport.pushRaw(last.slice(0, 17));
          setTimeout(() => fake.transport.pushRaw(last.slice(17)), 10);
        }, 10);
        return true;
      },
    });
    try {
      await session.startStream({ config: CONFIG_8 });
      const stopped = await session.stop();
      assert.equal(stopped.ok, true);
      assert.equal(stopped.value.capture.final, true);
      assert.equal(stopped.value.capture.bytesReceived, 2000);
      assert.equal(stopped.value.transportStats.staleDataFrames, 0);
      assert.equal(stopped.value.integrity.shortFrames, 0);
      assert.equal(stopped.value.complete, !dma);
      assert.deepEqual(stopped.value.integrity.reasons, dma ? ['flags-dma-err'] : []);
      assert.deepEqual(session.readSamples({ limit: 2000 }).value.samples, Array.from(data));
    } finally {
      await session.close();
    }
  }
});

test('expired STOP queued behind CONFIG and START leaves the first split SKYL frame intact', async () => {
  const { fake, session } = await makeSession({}, { stopTimeoutMs: 30 });
  const payload = fixtureBytes(64);
  const frame = encodeSkylFrame(0, payload);
  const write = fake.transport.write;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  fake.transport.write = async (...args) => {
    if (++writes === 1) {
      entered.resolve();
      await release.promise;
    }
    await write(...args);
    if (writes === 2) fake.transport.pushRaw(frame.slice(0, 20));
  };
  try {
    const starting = session.startStream({ config: CONFIG_8 });
    await entered.promise;
    const stopped = await session.stop();
    release.resolve();
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal((await starting).ok, true);
    await new Promise((resolve) => setImmediate(resolve));
    fake.transport.pushRaw(frame.slice(20));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 0);
    assert.deepEqual(session.readSamples({ limit: 64 }).value.samples, [...payload]);
  } finally {
    release.resolve();
    await session.close();
  }
});

test('STOP timeout marks captureState unknown/dirty, blocks writes, never retries, and read-only STATUS reconciles', async () => {
  const { fake, session } = await makeSession({ stopBehavior: 'timeout' }, { stopTimeoutMs: 40, commandTimeoutMs: 80 });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true);
    fake.emitStream(fixtureBytes(20));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopped = await session.stop();
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(stopped.executed, true);
    assert.equal(stopped.outcome, 'unknown');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.equal(session.writeBlocked, true);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 1);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_START_STREAM), 1);
    // Writes are rejected while dirty; no blind STOP/START resend.
    const blocked = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 32 } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(blocked.error.details.reason, 'state-unknown-dirty');
    assert.equal(fake.countRequests(SKY_OPCODES.LA_START_STREAM), 1);
    const configBlocked = await session.config({ width: 8, clkSrc: 1, sampleCount: 32 });
    assert.equal(configBlocked.ok, false);
    assert.equal(configBlocked.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);

    // Reconcile only via read-only LA_STATUS after the firmware reports non-running.
    const snapshot = await session.queryStatus({ refresh: false });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.value.refreshed, false);
    assert.equal(session.dirty, true);
    const beforeStatus = fake.countRequests(SKY_OPCODES.LA_STATUS);
    fake.respondDeferredStop();
    const reconciled = await session.queryStatus({ refresh: true });
    assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
    assert.equal(reconciled.value.reconciled, true);
    assert.equal(session.dirty, false);
    assert.equal(session.writeBlocked, false);
    assert.equal(session.captureState, 'stream_stopped');
    assert.equal(reconciled.value.complete, true);
    assert.equal(reconciled.value.capture.bytesReceived, 20);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STATUS), beforeStatus + 1);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 1, 'STOP was never blindly resent');
    const nextStart = await session.startBurst({ config: CONFIG_8 });
    assert.equal(nextStart.ok, true, JSON.stringify(nextStart));
  } finally {
    await session.close();
  }
});

test('disconnect during capture marks unknown/dirty and close does not pretend stopped', async () => {
  const { fake, session } = await makeSession();
  try {
    await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    fake.transport.fail(Object.assign(new Error('usb gone'), { code: 'LOGIC_DISCONNECTED' }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(session.linkState, 'disconnected');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.equal(session.writeBlocked, true);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 0);
    const closed = await session.close();
    assert.equal(closed.ok, false);
    assert.equal(closed.value.closed, false);
    assert.equal(closed.value.stopAttempted, false);
    assert.equal(session.captureState, 'unknown');
  } finally {
    await session.close();
  }
});

test('read paging, cursor expiry across captures/generations and bounded events cursor', async () => {
  const { session } = await makeSession();
  try {
    assert.equal((await session.startBurst({ config: CONFIG_8 })).ok, true);
    const page1 = session.readSamples({ limit: 16 });
    assert.equal(page1.ok, true);
    assert.equal(page1.value.sampleCount, 16);
    assert.equal(page1.value.eof, false);
    assert.equal(page1.value.offsetBytes, 0);
    assert.equal(typeof page1.value.nextCursor, 'string');
    assert.equal(typeof page1.value.dataBase64, 'string');
    assert.equal(page1.value.encoding, 'base64');
    const page2 = session.readSamples({ cursor: page1.value.nextCursor, limit: 16 });
    assert.equal(page2.ok, true);
    assert.equal(page2.value.sampleStart, 16);
    assert.equal(page2.value.sampleCount, 16);
    const overLimit = session.readSamples({ limit: 16385 });
    assert.equal(overLimit.ok, false);
    assert.equal(overLimit.error.details.reason, 'invalid-limit');
    assert.equal(overLimit.executed, false);
    assert.equal(overLimit.outcome, 'not-executed');
    const badCursor = session.readSamples({ cursor: 'not-a-cursor' });
    assert.equal(badCursor.ok, false);
    assert.equal(badCursor.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(badCursor.error.details.reason, 'invalid-cursor');
    assert.equal(badCursor.executed, false);
    assert.equal(badCursor.outcome, 'not-executed');
    const badLimit = session.readSamples({ limit: 0 });
    assert.equal(badLimit.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(badLimit.executed, false);
    assert.equal(badLimit.outcome, 'not-executed');
    const badEdges = session.readEdges({ channels: [8] });
    assert.equal(badEdges.ok, false);
    assert.equal(badEdges.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(badEdges.executed, false);
    assert.equal(badEdges.outcome, 'not-executed');
    const badEdgesCursor = session.readEdges({ cursor: 'xyz' });
    assert.equal(badEdgesCursor.ok, false);
    assert.equal(badEdgesCursor.error.details.reason, 'invalid-cursor');
    assert.equal(badEdgesCursor.executed, false);
    assert.equal(badEdgesCursor.outcome, 'not-executed');
    const badMeasure = session.measure({ offsetSamples: -1 });
    assert.equal(badMeasure.ok, false);
    assert.equal(badMeasure.error.details.reason, 'invalid-offset');
    assert.equal(badMeasure.executed, false);
    assert.equal(badMeasure.outcome, 'not-executed');
    const capture1 = page1.value.captureId;
    const generation1 = page1.value.generation;
    const oldCursor = page1.value.nextCursor;
    const eventsBefore = session.readEvents({ limit: 50 });
    assert.equal(eventsBefore.ok, true);
    // New capture increments generation and invalidates old cursor/capture binding.
    assert.equal((await session.startBurst({ config: CONFIG_8 })).ok, true);
    const expired = session.readSamples({ cursor: oldCursor, limit: 16 });
    assert.equal(expired.ok, false);
    assert.equal(expired.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(expired.error.details.reason, 'capture-changed');
    const expiredGen = session.readSamples({ captureId: page1.value.captureId, generation: generation1, limit: 4 });
    assert.equal(expiredGen.ok, false);
    assert.equal(expiredGen.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    const eventsOld = session.readEvents({ captureId: capture1, generation: generation1, limit: 10 });
    assert.equal(eventsOld.ok, false);
    assert.equal(eventsOld.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    const afterGeneration = session.readEvents({ afterCursor: eventsBefore.value.nextCursor, limit: 10 });
    if (eventsBefore.value.nextCursor > 0) {
      assert.equal(afterGeneration.ok, false);
      assert.equal(afterGeneration.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    }
    const badEvents = session.readEvents({ limit: 513 });
    assert.equal(badEvents.ok, false);
    assert.equal(badEvents.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(badEvents.executed, false);
    assert.equal(badEvents.outcome, 'not-executed');
  } finally {
    await session.close();
  }
});

test('samples remain readable while integrity is incomplete for hardware OVR/DMA/drop flags', async () => {
  const { fake, session } = await makeSession();
  try {
    const result = await session.startBurst({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
    assert.equal(result.ok, true);
    // Mutate lastDeviceStatus is immutable snapshot; verify via buildIntegrity unit coverage
    // plus fake stream status carrying OVR counters.
    await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    fake.setDeviceStatus({
      pssi_ovr_count: 3,
      dma_error_count: 1,
      stream_dropped_bytes: 7,
      flags: LA_STAT_FLAGS.OVR | LA_STAT_FLAGS.DMA_ERR,
    });
    fake.emitStream(fixtureBytes(32));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.complete, false);
    for (const reason of ['pssi-ovr', 'dma-error', 'stream-dropped', 'flags-ovr', 'flags-dma-err']) {
      assert.ok(stopped.value.integrity.reasons.includes(reason), reason);
    }
    const samples = session.readSamples({ limit: 100 });
    assert.equal(samples.ok, true);
    assert.equal(samples.value.sampleCount, 32);
    assert.equal(samples.value.complete, false);
  } finally {
    await session.close();
  }
});

test('command timeout is single-flight, never retried, and explicit about executed/outcome', async () => {
  const { fake, session } = await makeSession({
    onRequest({ opcode }) {
      return opcode === SKY_OPCODES.LA_CONFIG; // swallow config response
    },
  }, { commandTimeoutMs: 40 });
  try {
    const result = await session.config({ width: 8, clkSrc: 1, sampleCount: 32 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'unknown');
    assert.equal(fake.countRequests(SKY_OPCODES.LA_CONFIG), 1);
  } finally {
    await session.close();
  }
});

test('startStream rejects clkSrc=2 before sending any device command; start failure surfaces firmware status', async () => {
  const { fake, session } = await makeSession();
  try {
    const rejected = await session.startStream({ config: { width: 8, clkSrc: 2, sampleCount: 8 } });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(rejected.error.details.reason, 'clk-src-unsupported-for-stream');
    assert.equal(rejected.executed, false);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_CONFIG), 0);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_START_STREAM), 0);
  } finally {
    await session.close();
  }
  const failed = await makeSession({ startErrorStatus: SKY_STATUS.BAD_STATE });
  try {
    const result = await failed.session.startBurst({ config: CONFIG_8 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.error.details.reason, 'firmware-bad-state');
    assert.equal(failed.session.currentCapture, null);
  } finally {
    await failed.session.close();
  }
});

test('start_burst read-back failure includes executed/outcome and derives captureState from device status', async () => {
  const { session } = await makeSession({ readBurstErrorStatus: SKY_STATUS.BAD_STATE });
  try {
    const result = await session.startBurst({ config: CONFIG_8 });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(result.error.details.reason, 'read-rejected');
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.capture.captureState, 'burst_done');
    assert.equal(session.captureState, 'burst_done');
  } finally {
    await session.close();
  }
  const { session: errorSession } = await makeSession({
    readBurstErrorStatus: SKY_STATUS.BAD_STATE,
    startBurstStatusState: LA_STATE.ERROR,
  });
  try {
    const result = await errorSession.startBurst({ config: CONFIG_8 });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.capture.captureState, 'error');
    assert.equal(errorSession.captureState, 'error');
  } finally {
    await errorSession.close();
  }
});


test('logic_edges cursor is bound to captureId, generation, channels and newest sample', async () => {
  const sampleData = Uint8Array.from([0x00, 0x03, 0x00, 0x00]);
  const config = { width: 8, clkSrc: 1, sampleCount: 4 };
  const { session } = await makeSession({ sampleData });
  try {
    assert.equal((await session.startBurst({ config })).ok, true);
    const firstPage = session.readEdges({ channels: [0, 1], limit: 1 });
    assert.equal(firstPage.ok, true, JSON.stringify(firstPage));
    assert.equal(typeof firstPage.value.nextCursor, 'string');
    const mismatch = session.readEdges({ channels: [1, 2], limit: 5, cursor: firstPage.value.nextCursor });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(mismatch.error.details.reason, 'cursor-channels-mismatch');
    assert.deepEqual(mismatch.error.details.cursorChannels, [0, 1]);
    assert.deepEqual(mismatch.error.details.currentChannels, [1, 2]);
    assert.equal(mismatch.executed, false);
    assert.equal(mismatch.outcome, 'not-executed');
    const page = session.readEdges({ channels: [0], limit: 1 });
    assert.equal(page.ok, true, JSON.stringify(page));
    const cursor = page.value.nextCursor;
    assert.equal(typeof cursor, 'string');
    const captureId = page.value.captureId;
    const generation = page.value.generation;
    const ahead = session.readEdges({
      channels: [0],
      limit: 5,
      cursor: encodeEdgeCursor(999999, 0, { captureId, generation, channels: [0] }),
    });
    assert.equal(ahead.ok, false);
    assert.equal(ahead.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(ahead.error.details.reason, 'cursor-ahead');
    assert.equal(ahead.error.details.cursorSampleIndex, 999999);
    assert.equal(ahead.executed, false);
    assert.equal(ahead.outcome, 'not-executed');
    assert.equal((await session.startBurst({ config })).ok, true);
    const stale = session.readEdges({ channels: [0], limit: 5, cursor });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, LOGIC_ERROR_CODES.CURSOR_EXPIRED);
    assert.equal(stale.error.details.reason, 'capture-changed');
    assert.equal(stale.error.details.cursorCaptureId, captureId);
    assert.equal(stale.error.details.cursorGeneration, generation);
    assert.notEqual(stale.error.details.captureId, captureId);
    assert.equal(stale.executed, false);
    assert.equal(stale.outcome, 'not-executed');
  } finally {
    await session.close();
  }
});

test('startStream firmware TIMEOUT enters error state like startBurst; other start failures restore prior state', async () => {
  const config = { width: 8, clkSrc: 1, sampleCount: 8 };
  const timedOut = await makeSession({ startStreamErrorStatus: SKY_STATUS.TIMEOUT });
  try {
    const result = await timedOut.session.startStream({ config });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(result.error.details.reason, 'firmware-timeout');
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(timedOut.session.captureState, 'error');
    assert.equal(timedOut.session.currentCapture, null);
  } finally {
    await timedOut.session.close();
  }
  const rejected = await makeSession({ startStreamErrorStatus: SKY_STATUS.BAD_STATE });
  try {
    const result = await rejected.session.startStream({ config });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(result.error.details.reason, 'firmware-bad-state');
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(rejected.session.captureState, 'idle');
    assert.equal(rejected.session.currentCapture, null);
  } finally {
    await rejected.session.close();
  }
});

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, budgetMs = 500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > budgetMs) throw new Error('timed out waiting for condition');
    await waitMs(2);
  }
}

test('STOP total budget covers write-lock queueing and an expired STOP is never sent', async () => {
  const fake = createFakeProbeTransport();
  const normalized = normalizeLogicDevice(sampleDevice());
  assert.equal(normalized.ok, true);
  const session = new LogicSession({
    sessionId: 'stop-lock-budget',
    device: normalized.device,
    transport: fake.transport,
    readPollMs: 2,
    commandTimeoutMs: 400,
    stopTimeoutMs: 80,
    closeTimeoutMs: 150,
  });
  try {
    const opened = await session.initialize();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const originalWrite = fake.transport.write.bind(fake.transport);
    let holdFirst = true;
    let writesWhileHeld = 0;
    fake.transport.write = (frame, options) => {
      if (holdFirst) {
        holdFirst = false;
        return new Promise(() => {}); // emulate a native write stuck in transport.write
      }
      writesWhileHeld += 1;
      return originalWrite(frame, options);
    };
    const blockedCommand = session.queryStatus({ refresh: true });
    await waitMs(15);
    const started = Date.now();
    const stopped = await session.stop();
    const elapsed = Date.now() - started;
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(stopped.executed, true);
    assert.equal(stopped.outcome, 'unknown');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.ok(elapsed >= 50 && elapsed < 190, `STOP took ${elapsed}ms with stopTimeoutMs 80`);
    const queryResult = await blockedCommand;
    assert.equal(queryResult.ok, false);
    await waitMs(30);
    assert.equal(writesWhileHeld, 0, 'expired STOP must not be sent after the write lock is released');
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 0);
  } finally {
    await session.close().catch(() => {});
  }
});

test('concurrent close is idempotent, rejects requests during the close window and keeps closed terminal', async () => {
  const { fake, session } = await makeSession();
  let releaseClose = null;
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    const originalClose = fake.transport.close.bind(fake.transport);
    let closeCalls = 0;
    fake.transport.close = () => {
      closeCalls += 1;
      return new Promise((resolve) => {
        releaseClose = () => {
          originalClose();
          resolve();
        };
      });
    };
    const first = session.close();
    assert.equal(session.closed, true, 'closed getter is true during the close window');
    const second = session.close();
    assert.equal(first, second, 'concurrent close calls share one in-flight close');
    await waitUntil(() => closeCalls === 1);
    assert.equal(closeCalls, 1);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 1, 'concurrent close must not send duplicate STOP');
    const statusDuringClose = await session.queryStatus({ refresh: false });
    assert.equal(statusDuringClose.ok, false);
    assert.equal(statusDuringClose.error.code, LOGIC_ERROR_CODES.NOT_OPEN);
    assert.equal(statusDuringClose.error.details.reason, 'closed');
    const startDuringClose = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(startDuringClose.ok, false);
    assert.equal(startDuringClose.error.code, LOGIC_ERROR_CODES.NOT_OPEN);
    const stopDuringClose = await session.stop();
    assert.equal(stopDuringClose.ok, false);
    assert.equal(stopDuringClose.error.code, LOGIC_ERROR_CODES.NOT_OPEN);
    releaseClose();
    releaseClose = null;
    const [closedA, closedB] = await Promise.all([first, second]);
    assert.deepEqual(closedA, closedB);
    assert.equal(closedA.ok, true);
    assert.equal(closedA.value.closed, true);
    assert.equal(closedA.value.captureState, 'closed');
    assert.equal(closedA.value.dirty, false);
    assert.equal(session.captureState, 'closed');
    assert.equal(session.dirty, false);
    assert.equal(session.closed, true);
    const third = await session.close();
    assert.equal(third.ok, true);
    assert.equal(third.value.captureState, 'closed');
    assert.equal(third.value.dirty, false);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_STOP), 1);
  } finally {
    if (releaseClose !== null) releaseClose();
    await session.close().catch(() => {});
  }
});

test('close total budget spans STOP and transport close without per-step stacking', async () => {
  const { fake, session } = await makeSession({}, { closeTimeoutMs: 120, commandTimeoutMs: 400, stopTimeoutMs: 400 });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    let closeTimeoutSeen = null;
    fake.transport.write = () => new Promise(() => {}); // STOP write stalls forever
    fake.transport.close = (options) => {
      closeTimeoutSeen = options?.timeoutMs;
      return new Promise(() => {});
    };
    const closeStarted = Date.now();
    const closed = await session.close();
    const elapsed = Date.now() - closeStarted;
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.value.closed, false);
    assert.equal(closed.value.stopAttempted, true);
    assert.equal(closed.value.stopSucceeded, false);
    assert.equal(closed.value.stopped, false);
    assert.equal(closed.value.transportUnconfirmed, true);
    assert.equal(closed.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(closed.value.captureState, 'unknown');
    assert.ok(elapsed >= 80 && elapsed < 220, `close took ${elapsed}ms with closeTimeoutMs 120`);
    assert.ok(closeTimeoutSeen !== null && closeTimeoutSeen <= 20, `transport close budget was ${closeTimeoutSeen}ms, expected remaining budget only`);
  } finally {
    await session.close().catch(() => {});
  }
});

test('pump idle waiting is bounded: empty and timed-out reads do not busy-spin', async () => {
  for (const mode of ['empty', 'timeout-flag', 'timeout-error']) {
    const fake = createFakeProbeTransport();
    const normalized = normalizeLogicDevice(sampleDevice());
    assert.equal(normalized.ok, true);
    const session = new LogicSession({
      sessionId: `poll-${mode}`,
      device: normalized.device,
      transport: fake.transport,
      readPollMs: 5,
    });
    try {
      const opened = await session.initialize();
      assert.equal(opened.ok, true, JSON.stringify(opened));
      let reads = 0;
      fake.transport.read = () => {
        reads += 1;
        if (mode === 'timeout-error') {
          return Promise.reject(Object.assign(new Error('read timeout'), { code: 'LOGIC_READ_TIMEOUT', timeout: true }));
        }
        const empty = new Uint8Array(0);
        if (mode === 'timeout-flag') Object.defineProperty(empty, 'timeout', { value: true });
        return Promise.resolve(empty);
      };
      await waitMs(10);
      const before = reads;
      await waitMs(100);
      const delta = reads - before;
      assert.ok(delta >= 1, `${mode}: pump kept polling`);
      assert.ok(delta < 80, `${mode}: pump did ${delta} idle reads in 100ms (busy loop regression)`);
    } finally {
      await session.close().catch(() => {});
    }
  }
});

test('command timeout aborts an in-flight transport write so it cannot be delivered late', async () => {
  const fake = createFakeProbeTransport();
  const normalized = normalizeLogicDevice(sampleDevice());
  assert.equal(normalized.ok, true);
  const session = new LogicSession({
    sessionId: 'late-write',
    device: normalized.device,
    transport: fake.transport,
    readPollMs: 2,
    commandTimeoutMs: 40,
  });
  try {
    const opened = await session.initialize();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    let sawSignal = false;
    let aborted = false;
    let configWrites = 0;
    fake.transport.write = (frame, options) => {
      configWrites += 1;
      const signal = options?.signal;
      sawSignal = signal instanceof AbortSignal;
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('write cancelled'), { code: 'LOGIC_WRITE_TIMEOUT', timeout: true }));
        }, { once: true });
      });
    };
    const result = await session.config({ width: 8, clkSrc: 1, sampleCount: 32 });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'unknown');
    assert.equal(sawSignal, true, 'session passes an abort signal and timeout budget to transport.write');
    assert.equal(aborted, true, 'timed-out command aborts its pending transport write');
    assert.equal(configWrites, 1);
    assert.equal(fake.countRequests(SKY_OPCODES.LA_CONFIG), 0);
  } finally {
    await session.close().catch(() => {});
  }
});

test('structured active timeout read error invalidates a session exactly once without a transport error callback', async () => {
  const { fake, session } = await makeSession({}, { stopTimeoutMs: 80, closeTimeoutMs: 150 });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    const fault = Object.assign(new Error('WinUSB read active I/O exceeded native timeout policy'), {
      code: 'LOGIC_DISCONNECTED',
      reason: 'read-active-timeout',
      timeout: true,
      activeTimeout: true,
      transportBroken: true,
      transportFault: true,
    });
    fake.transport.read = () => Promise.reject(fault);
    await waitUntil(() => session.linkState === 'disconnected', 500);
    assert.equal(session.linkState, 'disconnected');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.equal(session.writeBlocked, true);
    const events = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(events.ok, true);
    const unknownEvents = events.value.events.filter((event) => event.type === 'capture_unknown');
    assert.equal(unknownEvents.length, 1, 'capture invalidation is emitted once');
    assert.equal(unknownEvents[0].data.reason, 'read-active-timeout');
    assert.equal(unknownEvents[0].data.activeTimeout, true);
    assert.equal(unknownEvents[0].data.transportBroken, true);
    assert.equal(unknownEvents[0].data.transportFault, true);
    assert.equal(unknownEvents[0].data.op, 'read');
    fake.transport.fail(fault);
    fake.transport.fail(fault);
    await waitMs(10);
    const repeated = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(repeated.ok, true);
    assert.equal(repeated.value.events.filter((event) => event.type === 'capture_unknown').length, 1);
    assert.equal(repeated.value.events.filter((event) => event.type === 'session_disconnected').length, 0);
    const statusStart = Date.now();
    const status = await session.queryStatus({ refresh: false });
    const statusElapsed = Date.now() - statusStart;
    assert.ok(statusElapsed < 100, `status read took ${statusElapsed}ms after structured fault`);
    assert.equal(status.ok, false);
    assert.equal(status.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(status.executed, false);
    assert.equal(status.outcome, 'not-executed');
    const stopStart = Date.now();
    const stopped = await session.stop();
    const stopElapsed = Date.now() - stopStart;
    assert.ok(stopElapsed < 100, `STOP took ${stopElapsed}ms after structured fault`);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(stopped.executed, false);
    assert.equal(stopped.outcome, 'unknown');
    const closeStart = Date.now();
    const closed = await session.close();
    const closeElapsed = Date.now() - closeStart;
    assert.ok(closeElapsed < 600, `close took ${closeElapsed}ms after structured fault`);
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.value.closed, false);
    assert.equal(closed.value.stopAttempted, false);
    assert.equal(closed.value.captureState, 'unknown');
    const closedAgain = await session.close();
    assert.equal(closedAgain.ok, false);
    assert.equal(closedAgain.value.closed, false);
  } finally {
    await session.close().catch(() => {});
  }
});

test('waiter errors and capture events carry consistent whitelisted transport fault fields', async () => {
  const { fake, session } = await makeSession({}, { stopTimeoutMs: 100, closeTimeoutMs: 200 });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    const capture = session.currentCapture;
    assert.ok(capture !== null);
    const generation = session.generation;
    let signalWrite;
    const writeStarted = new Promise((resolve) => { signalWrite = resolve; });
    fake.transport.write = () => {
      signalWrite();
      return new Promise(() => {});
    };
    const pending = session.queryStatus({ refresh: true });
    await writeStarted;
    const fault = Object.assign(new Error('WinUSB write active I/O exceeded native timeout policy'), {
      code: 'LOGIC_DISCONNECTED',
      reason: 'write-active-timeout',
      timeout: true,
      activeTimeout: true,
      transportBroken: true,
      transportFault: true,
      op: 'write',
      devicePath: '\\\\?\\usb#vid_1209&pid_0001&mi_05#secret',
      raw: { secret: true, nested: { unbounded: true } },
    });
    fake.transport.fail(fault);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    const details = result.error.details;
    assert.equal(details.reason, 'write-active-timeout');
    assert.equal(details.activeTimeout, true);
    assert.equal(details.transportBroken, true);
    assert.equal(details.transportFault, true);
    assert.equal(details.op, 'write');
    assert.equal(details.captureId, capture.captureId);
    assert.equal(details.generation, generation);
    assert.equal(details.devicePath, undefined);
    assert.equal(details.raw, undefined);
    const events = session.readEvents({ afterCursor: 0, limit: 100 }).value.events;
    const unknown = events.filter((event) => event.type === 'capture_unknown');
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].data.reason, 'write-active-timeout');
    assert.equal(unknown[0].data.activeTimeout, true);
    assert.equal(unknown[0].data.transportBroken, true);
    assert.equal(unknown[0].data.transportFault, true);
    assert.equal(unknown[0].data.op, 'write');
    assert.equal(unknown[0].data.raw, undefined);
    assert.equal(unknown[0].data.devicePath, undefined);
    assert.equal(unknown[0].captureId, capture.captureId);
    assert.equal(unknown[0].generation, generation);
  } finally {
    await session.close().catch(() => {});
  }
});

test('write-error wrapping forwards transportFault, op, captureId and generation without raw error data', async () => {
  const { fake, session } = await makeSession({}, { stopTimeoutMs: 100, closeTimeoutMs: 200 });
  try {
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    const capture = session.currentCapture;
    const generation = session.generation;
    const fault = Object.assign(new Error('WinUSB write active I/O exceeded native timeout policy'), {
      code: 'LOGIC_DISCONNECTED',
      reason: 'write-active-timeout',
      timeout: true,
      activeTimeout: true,
      transportBroken: true,
      transportFault: true,
      op: 'write',
      devicePath: '\\\\?\\secret',
      raw: { secret: true },
    });
    fake.transport.write = () => Promise.reject(fault);
    const stopped = await session.stop();
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    const details = stopped.error.details;
    assert.equal(details.reason, 'write-active-timeout');
    assert.equal(details.activeTimeout, true);
    assert.equal(details.transportBroken, true);
    assert.equal(details.transportFault, true);
    assert.equal(details.op, 'write');
    assert.equal(details.captureId, capture.captureId);
    assert.equal(details.generation, generation);
    assert.equal(details.devicePath, undefined);
    assert.equal(details.raw, undefined);
    const events = session.readEvents({ afterCursor: 0, limit: 100 }).value.events;
    const unknown = events.filter((event) => event.type === 'capture_unknown');
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].data.reason, 'write-active-timeout');
    assert.equal(unknown[0].data.transportFault, true);
    assert.equal(unknown[0].data.op, 'write');
  } finally {
    await session.close().catch(() => {});
  }
});

test('session_disconnected event forwards transportFault and op without leaking raw error objects', async () => {
  const { fake, session } = await makeSession();
  try {
    const fault = Object.assign(new Error('WinUSB read active I/O exceeded native timeout policy'), {
      code: 'LOGIC_DISCONNECTED',
      reason: 'read-active-timeout',
      timeout: true,
      activeTimeout: true,
      transportBroken: true,
      transportFault: true,
      op: 'read',
      devicePath: '\\\\?\\secret',
      raw: { secret: true },
    });
    fake.transport.read = () => Promise.reject(fault);
    await waitUntil(() => session.linkState === 'disconnected', 500);
    assert.equal(session.linkState, 'disconnected');
    const events = session.readEvents({ afterCursor: 0, limit: 100 }).value.events;
    const disconnected = events.filter((event) => event.type === 'session_disconnected');
    assert.equal(disconnected.length, 1);
    const data = disconnected[0].data;
    assert.equal(data.reason, 'read-active-timeout');
    assert.equal(data.activeTimeout, true);
    assert.equal(data.transportBroken, true);
    assert.equal(data.transportFault, true);
    assert.equal(data.op, 'read');
    assert.equal(data.devicePath, undefined);
    assert.equal(data.raw, undefined);
    assert.equal(events.filter((event) => event.type === 'capture_unknown').length, 0);
  } finally {
    await session.close().catch(() => {});
  }
});

test('stream seq gap 10->12 is retained as a capture break and measurement never splices payloads', async () => {
  const { fake, session } = await makeSession();
  try {
    await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
    fake.transport.pushRaw(encodeSkylFrame(10, Uint8Array.from([0, 1, 1, 1])));
    fake.transport.pushRaw(encodeSkylFrame(12, Uint8Array.from([1, 1, 0, 1, 1, 1, 0])));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.complete, false);
    assert.equal(stopped.value.integrity.seqGaps, 1);
    assert.equal(stopped.value.integrity.gapFrames, 1);
    assert.ok(stopped.value.integrity.reasons.includes('seq-gap'));
    assert.equal(stopped.value.capture.breaks.length, 1);
    assert.deepEqual(stopped.value.capture.breaks[0], {
      offsetBytes: 4,
      offsetSamples: 4,
      aligned: true,
      reason: 'seq-gap',
      reasons: ['seq-gap'],
    });
    assert.deepEqual(session.snapshot().capture.breaks, stopped.value.capture.breaks);
    const measured = session.measure({ channels: [0] });
    assert.equal(measured.ok, true, JSON.stringify(measured));
    assert.equal(measured.value.complete, false);
    assert.deepEqual(measured.value.gapRanges.map((gap) => [gap.startSample, gap.endSample, gap.reasons]), [
      [4, 4, ['seq-gap']],
    ]);
    assert.deepEqual(measured.value.segments, [
      { startSample: 0, endSample: 4, sampleCount: 4 },
      { startSample: 4, endSample: 11, sampleCount: 7 },
    ]);
    const channel = measured.value.channels[0];
    assert.notEqual(channel.pulseWidth.high.firstSamples, 5);
    assert.equal(channel.pulseWidth.high.firstSamples, 3);
    assert.notEqual(channel.period.firstSamples, 6);
    assert.equal(channel.period.count, 0);
    assert.equal(channel.dutyCycle.count, 0);
    assert.notEqual(channel.dutyCycle.first, 5 / 6);
    assert.equal(channel.pulseWidth.high.complete, false);
    assert.equal(channel.incomplete.dueToBreaks, true);
    assert.equal(channel.incomplete.highPulseOpenAtSegmentBoundary, true);
    assert.ok(measured.value.completeness.reasons.includes('seq-gap'));
    assert.ok(measured.value.incompleteReasons.includes('seq-gap'));
  } finally {
    await session.close();
  }
});

test('stream bad CRC, bad magic and resync become explicit breaks with preserved integrity counts', async () => {
  const payload = Uint8Array.from([1, 1, 0, 1, 1, 1, 0]);
  const frame10 = encodeSkylFrame(10, Uint8Array.from([0, 1, 1, 1]));
  const frame11 = encodeSkylFrame(11, payload);
  const frame12 = encodeSkylFrame(12, payload);
  const badCrc = encodeSkylFrame(11, payload);
  badCrc[8] ^= 0xff;
  const cases = [
    {
      label: 'bad-crc',
      frames: [frame10, badCrc, frame12],
      expectedReason: 'bad-header-crc',
      integrityReasons: ['seq-gap', 'bad-frame', 'bad-header-crc'],
      counts: { seqGaps: 1, gapFrames: 1, badHeaderCrc: 1, badFrames: 1 },
    },
    {
      label: 'bad-magic',
      frames: [frame10, Uint8Array.from([0, 0x53, 0x4b, 0, 0x11, 0x22]), frame11],
      expectedReason: 'bad-magic',
      integrityReasons: ['bad-frame', 'bad-magic'],
      counts: { seqGaps: 0, badMagic: 2, badFrames: 2 },
    },
    {
      label: 'resync',
      frames: [frame10, Uint8Array.from([0x53, 0x4b, 0x59]), frame11],
      expectedReason: 'bad-magic',
      integrityReasons: ['bad-frame', 'bad-magic'],
      counts: { seqGaps: 0, badMagic: 1, badFrames: 1 },
    },
  ];
  for (const entry of cases) {
    const { fake, session } = await makeSession();
    try {
      await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
      for (const frame of entry.frames) fake.transport.pushRaw(frame);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, `${entry.label}: ${JSON.stringify(stopped)}`);
      assert.equal(stopped.value.complete, false, entry.label);
      for (const reason of entry.integrityReasons) {
        assert.ok(stopped.value.integrity.reasons.includes(reason), `${entry.label}: ${reason}`);
      }
      for (const [key, value] of Object.entries(entry.counts)) {
        assert.equal(stopped.value.integrity[key], value, `${entry.label}: ${key}`);
      }
      assert.equal(stopped.value.capture.breaks.length, 1, entry.label);
      assert.equal(stopped.value.capture.breaks[0].offsetBytes, 4, entry.label);
      assert.ok(stopped.value.capture.breaks[0].reasons.includes(entry.expectedReason), `${entry.label}: ${JSON.stringify(stopped.value.capture.breaks[0])}`);
      assert.ok(stopped.value.capture.breaks[0].reasons.includes('resync'), entry.label);
      const measured = session.measure({ channels: [0] });
      assert.equal(measured.ok, true, `${entry.label}: ${JSON.stringify(measured)}`);
      assert.equal(measured.value.complete, false, entry.label);
      assert.equal(measured.value.gapRanges.length, 1, entry.label);
      assert.equal(measured.value.gapRanges[0].startSample, 4, entry.label);
      assert.ok(measured.value.gapRanges[0].reasons.includes(entry.expectedReason), entry.label);
      const channel = measured.value.channels[0];
      assert.notEqual(channel.pulseWidth.high.firstSamples, 5, entry.label);
      assert.equal(channel.pulseWidth.high.firstSamples, 3, entry.label);
      assert.notEqual(channel.period.firstSamples, 6, entry.label);
      assert.equal(channel.period.count, 0, entry.label);
      assert.equal(channel.dutyCycle.count, 0, entry.label);
      assert.notEqual(channel.dutyCycle.first, 5 / 6, entry.label);
      assert.equal(channel.pulseWidth.high.complete, false, entry.label);
      assert.equal(channel.incomplete.dueToBreaks, true, entry.label);
    } finally {
      await session.close();
    }
  }
});

test('multi-segment measure window splits at every retained break and reports all gap ranges', async () => {
  const { fake, session } = await makeSession();
  try {
    await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
    fake.transport.pushRaw(encodeSkylFrame(10, Uint8Array.from([0, 1, 1, 1])));
    fake.transport.pushRaw(encodeSkylFrame(12, Uint8Array.from([1, 1, 0, 1, 1, 1, 0])));
    fake.transport.pushRaw(encodeSkylFrame(14, Uint8Array.from([1, 1, 0, 1, 1, 1, 0])));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.deepEqual(stopped.value.capture.breaks.map((entry) => [entry.offsetBytes, entry.reasons]), [
      [4, ['seq-gap']],
      [11, ['seq-gap']],
    ]);
    const full = session.measure({ channels: [0] });
    assert.equal(full.ok, true, JSON.stringify(full));
    assert.deepEqual(full.value.segments, [
      { startSample: 0, endSample: 4, sampleCount: 4 },
      { startSample: 4, endSample: 11, sampleCount: 7 },
      { startSample: 11, endSample: 18, sampleCount: 7 },
    ]);
    assert.equal(full.value.gapRanges.length, 2);
    assert.equal(full.value.channels[0].period.count, 0);
    assert.equal(full.value.channels[0].dutyCycle.count, 0);
    assert.notEqual(full.value.channels[0].pulseWidth.high.firstSamples, 5);

    const windowed = session.measure({ channels: [0], offsetSamples: 2, sampleCount: 14 });
    assert.equal(windowed.ok, true, JSON.stringify(windowed));
    assert.deepEqual(windowed.value.segments, [
      { startSample: 2, endSample: 4, sampleCount: 2 },
      { startSample: 4, endSample: 11, sampleCount: 7 },
      { startSample: 11, endSample: 16, sampleCount: 5 },
    ]);
    assert.deepEqual(windowed.value.gapRanges.map((gap) => [gap.startSample, gap.endSample]), [[4, 4], [11, 11]]);
    assert.equal(windowed.value.channels[0].period.count, 0);
    assert.equal(windowed.value.channels[0].dutyCycle.count, 0);
    assert.equal(windowed.value.channels[0].pulseWidth.high.firstSamples, 3);
    assert.notEqual(windowed.value.channels[0].pulseWidth.high.firstSamples, 5);
    assert.ok(windowed.value.completeness.reasons.includes('seq-gap'));
  } finally {
    await session.close();
  }
});

test('burst finalize flushes a partial trailing SKYL frame into short-frame/resync tail break and incomplete capture', async () => {
  const tails = [
    ['short-header', encodeSkylFrame(11, Uint8Array.from([1, 2, 3])).slice(0, 8)],
    ['full-header-missing-payload', encodeSkylFrame(11, Uint8Array.from([1, 2, 3])).slice(0, 12)],
    ['partial-payload', encodeSkylFrame(11, Uint8Array.from([1, 2, 3])).slice(0, 13)],
  ];
  for (const [label, tail] of tails) {
    let injected = false;
    const fake = createFakeProbeTransport({
      onRequest({ opcode, seq, fake: fakeApi }) {
        if (opcode !== SKY_OPCODES.LA_READ_BURST || injected) return false;
        injected = true;
        const body = new Uint8Array(8);
        body[0] = 8;
        fakeApi.transport.pushRaw(encodeSky1Response(opcode, seq, SKY_STATUS.OK, body));
        fakeApi.transport.pushRaw(encodeSkylFrame(10, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0])));
        fakeApi.transport.pushRaw(tail);
        return true;
      },
    });
    const normalized = normalizeLogicDevice(sampleDevice());
    assert.equal(normalized.ok, true);
    const session = new LogicSession({
      sessionId: `burst-tail-${label}`,
      device: normalized.device,
      transport: fake.transport,
      readPollMs: 2,
    });
    try {
      const opened = await session.initialize();
      assert.equal(opened.ok, true, `${label}: ${JSON.stringify(opened)}`);
      const result = await session.startBurst({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
      assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
      assert.equal(result.value.complete, false, label);
      assert.equal(result.value.integrity.ok, false, label);
      assert.equal(result.value.integrity.shortFrames, 1, label);
      assert.ok(result.value.integrity.reasons.includes('short-frame'), label);
      assert.ok(result.value.integrity.reasons.includes('bad-frame'), label);
      assert.equal(result.value.breaks.length, 1, `${label}: ${JSON.stringify(result.value.breaks)}`);
      assert.equal(result.value.breaks[0].offsetBytes, 8, label);
      for (const reason of ['short-frame', 'bad-frame', 'resync']) {
        assert.ok(result.value.breaks[0].reasons.includes(reason), `${label}: ${reason}`);
      }
      const measured = session.measure({ channels: [0] });
      assert.equal(measured.ok, true, `${label}: ${JSON.stringify(measured)}`);
      assert.equal(measured.value.complete, false, label);
      assert.ok(measured.value.incompleteReasons.includes('short-frame'), label);
      assert.ok(measured.value.gapRanges.some((gap) => gap.startSample === 8 && gap.reasons.includes('short-frame')), label);
      assert.equal(measured.value.channels[0].complete, false, label);
      assert.notEqual(measured.value.complete, true, label);
    } finally {
      await session.close();
    }
  }
});

test('stream finalize flushes truncated header/payload tails and never reports complete=true', async () => {
  const tails = [
    ['short-header', encodeSkylFrame(11, Uint8Array.from([1, 2, 3])).slice(0, 8)],
    ['full-header-missing-payload', encodeSkylFrame(11, Uint8Array.from([1, 2, 3])).slice(0, 12)],
    ['partial-payload', encodeSkylFrame(11, Uint8Array.from([1, 2, 3])).slice(0, 13)],
  ];
  for (const [label, tail] of tails) {
    const { fake, session } = await makeSession();
    try {
      await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
      fake.transport.pushRaw(encodeSkylFrame(10, Uint8Array.from([0, 0, 0, 0])));
      fake.transport.pushRaw(tail);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, `${label}: ${JSON.stringify(stopped)}`);
      assert.equal(stopped.value.complete, false, label);
      assert.equal(stopped.value.integrity.shortFrames, 1, label);
      assert.ok(stopped.value.integrity.reasons.includes('short-frame'), label);
      assert.ok(stopped.value.integrity.reasons.includes('bad-frame'), label);
      assert.equal(stopped.value.capture.breaks.length, 1, `${label}: ${JSON.stringify(stopped.value.capture.breaks)}`);
      assert.equal(stopped.value.capture.breaks[0].offsetBytes, 4, label);
      for (const reason of ['short-frame', 'bad-frame', 'resync']) {
        assert.ok(stopped.value.capture.breaks[0].reasons.includes(reason), `${label}: ${reason}`);
      }
      const measured = session.measure({ channels: [0] });
      assert.equal(measured.ok, true, `${label}: ${JSON.stringify(measured)}`);
      assert.equal(measured.value.complete, false, label);
      assert.ok(measured.value.incompleteReasons.includes('short-frame'), label);
      assert.ok(measured.value.gapRanges.some((gap) => gap.startSample === 4 && gap.reasons.includes('short-frame')), label);
      assert.notEqual(measured.value.complete, true, label);
    } finally {
      await session.close();
    }
  }
});

test('readEdges accepts capture breaks and never returns a deltaSamples=1 edge across a seq gap', async () => {
  const cases = [
    {
      label: 'cross-gap-level-change',
      frames: [[10, [0, 0]], [12, [1, 1]]],
      expectedEdges: [],
    },
    {
      label: 'edge-inside-second-segment',
      frames: [[10, [0, 0]], [12, [0, 1]]],
      expectedEdges: [{ sampleIndex: 3, previousSampleIndex: 2, direction: 'rising' }],
    },
  ];
  for (const entry of cases) {
    const { fake, session } = await makeSession();
    try {
      await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
      for (const [seq, payload] of entry.frames) {
        fake.transport.pushRaw(encodeSkylFrame(seq, Uint8Array.from(payload)));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, `${entry.label}: ${JSON.stringify(stopped)}`);
      assert.equal(stopped.value.complete, false, entry.label);
      const measured = session.measure({ channels: [0] });
      assert.ok(measured.value.gapRanges.some((gap) => gap.startSample === 2), entry.label);
      const edges = session.readEdges({ channels: [0] });
      assert.equal(edges.ok, true, `${entry.label}: ${JSON.stringify(edges)}`);
      assert.equal(edges.value.complete, false, entry.label);
      assert.ok(edges.value.completeness.reasons.includes('seq-gap'), entry.label);
      assert.ok(edges.value.incompleteReasons.includes('seq-gap'), entry.label);
      assert.deepEqual(edges.value.gapRanges.map((gap) => [gap.startSample, gap.endSample, gap.reasons]), [
        [2, 2, ['seq-gap']],
      ], entry.label);
      assert.deepEqual(
        edges.value.edges.map((edge) => ({
          sampleIndex: edge.sampleIndex,
          previousSampleIndex: edge.previousSampleIndex,
          direction: edge.direction,
        })),
        entry.expectedEdges,
        entry.label,
      );
      assert.equal(
        edges.value.edges.some((edge) => edge.sampleIndex === 2 && edge.deltaSamples === 1),
        false,
        entry.label,
      );
      for (const edge of edges.value.edges) assert.equal(edge.deltaSamples, 1, entry.label);
    } finally {
      await session.close();
    }
  }
});

test('stream sequence gaps count definite missing frames only while classifying duplicate/out-of-order/forward-jump/wrap', async () => {
  const cases = [
    { label: 'duplicate', seqs: [10, 10], classification: 'duplicate', missingFrames: null, gapFrames: 0, legacyGapFrames: 65535, ambiguous: true, complete: false },
    { label: 'out-of-order', seqs: [10, 9], classification: 'out-of-order', missingFrames: null, gapFrames: 0, legacyGapFrames: 65534, ambiguous: true, complete: false },
    { label: 'forward-gap', seqs: [10, 12], classification: 'forward-jump', missingFrames: 1, gapFrames: 1, legacyGapFrames: 1, ambiguous: false, complete: false },
    { label: 'large-jump', seqs: [10, 500], classification: 'forward-jump', missingFrames: 489, gapFrames: 489, legacyGapFrames: 489, ambiguous: false, complete: false },
    { label: 'normal-wrap', seqs: [65535, 0], classification: null, missingFrames: null, gapFrames: 0, legacyGapFrames: 0, ambiguous: false, complete: true },
  ];
  const emptyCounts = {
    duplicate: 0,
    'out-of-order': 0,
    'forward-jump': 0,
    'wrap-ambiguous': 0,
  };
  for (const entry of cases) {
    const { fake, session } = await makeSession();
    try {
      await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 64 } });
      for (const seq of entry.seqs) {
        fake.transport.pushRaw(encodeSkylFrame(seq, Uint8Array.from([0, 1, 1, 0])));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, `${entry.label}: ${JSON.stringify(stopped)}`);
      assert.equal(stopped.value.complete, entry.complete, entry.label);
      const integrity = stopped.value.integrity;
      if (entry.classification === null) {
        assert.equal(integrity.seqGaps, 0, entry.label);
        assert.equal(integrity.gapFrames, 0, entry.label);
        assert.deepEqual(integrity.sequence.classificationCounts, emptyCounts, entry.label);
        assert.equal(integrity.sequence.ambiguousCount, 0, entry.label);
        assert.equal(stopped.value.capture.breaks.length, 0, entry.label);
        const events = session.readEvents({ limit: 100 });
        assert.equal(events.value.events.some((event) => event.type === 'seq-gap'), false, entry.label);
        continue;
      }
      assert.equal(integrity.seqGaps, 1, entry.label);
      assert.equal(integrity.gapFrames, entry.gapFrames, entry.label);
      if (entry.gapFrames === 0 && entry.legacyGapFrames > 0) {
        // Duplicate/out-of-order have no definite missing frames: outward
        // gapFrames must be 0, never the misleading legacy 65535/65534 delta.
        assert.equal(integrity.gapFrames, 0, entry.label);
        assert.notEqual(integrity.gapFrames, entry.legacyGapFrames, entry.label);
        assert.notEqual(integrity.gapFrames, 65535, entry.label);
        assert.notEqual(integrity.gapFrames, 65534, entry.label);
      }
      assert.equal(integrity.sequence.classificationCounts[entry.classification], 1, entry.label);
      assert.equal(
        Object.entries(integrity.sequence.classificationCounts)
          .filter(([key]) => key !== entry.classification)
          .reduce((sum, [, value]) => sum + value, 0),
        0,
        entry.label,
      );
      assert.equal(integrity.sequence.ambiguousCount, entry.ambiguous ? 1 : 0, entry.label);
      assert.equal(typeof integrity.sequence.note, 'string', entry.label);
      assert.equal(stopped.value.capture.breaks.length, 1, entry.label);
      assert.equal(stopped.value.capture.breaks[0].offsetBytes, 4, entry.label);
      assert.ok(stopped.value.capture.breaks[0].reasons.includes('seq-gap'), entry.label);
      const events = session.readEvents({ limit: 100 });
      const seqEvents = events.value.events.filter((event) => event.type === 'seq-gap');
      assert.equal(seqEvents.length, 1, `${entry.label}: ${JSON.stringify(events.value.events)}`);
      const data = seqEvents[0].data;
      assert.equal(data.classification, entry.classification, entry.label);
      assert.equal(data.missingFrames, entry.missingFrames, entry.label);
      assert.equal(data.missingFramesDefinite, entry.classification === 'forward-jump', entry.label);
      assert.equal(data.wrapAmbiguous, entry.ambiguous, entry.label);
      assert.equal(data.ambiguous, entry.ambiguous, entry.label);
      assert.equal(data.legacyGapFrames, entry.legacyGapFrames, entry.label);
      assert.equal(typeof data.legacyGapFramesMeaning, 'string', entry.label);
      if (entry.ambiguous) assert.equal(typeof data.ambiguity, 'string', entry.label);
      else assert.equal(data.ambiguity, null, entry.label);
    } finally {
      await session.close();
    }
  }
});

/* ─────────────────────── item349: 16-bit session phase-unknown ─────────────────────── */

const PHASE_SESSION_TRUE_SAMPLES = [
  0x0000, 0x0000, 0x0000, 0x0101, 0x0001, 0x0101,
  0x0000, 0x0100, 0x0001, 0x0101, 0x0001, 0x0000,
];

function phaseSessionFixture() {
  const trueBytes = Uint8Array.from(
    PHASE_SESSION_TRUE_SAMPLES.flatMap((sample) => [sample & 0xff, (sample >>> 8) & 0xff]),
  );
  const prefix = trueBytes.subarray(0, 3);
  const post = trueBytes.subarray(4); // 20 bytes; true byte 3 (1 byte) is lost
  const rest = new Uint8Array(21);
  rest.set(post, 0);
  rest[20] = 0x00; // trailing byte keeps store length 24 (even)
  const received = new Uint8Array(24);
  received.set(prefix, 0);
  received.set(rest, 3);
  return { trueBytes, prefix, post, rest, received };
}

function phaseCompactMeasure(measured) {
  return {
    complete: measured.value.complete,
    precision: measured.value.precision,
    reasons: measured.value.completenessReasons,
    phaseUnknown: measured.value.phaseUnknown,
    gaps: measured.value.gapRanges,
    segments: measured.value.segments,
    channels: measured.value.channels.map((channel) => ({
      channel: channel.channel,
      complete: channel.complete,
      reasons: channel.incompleteReasons,
      edges: channel.edgeCount,
      highCount: channel.pulseWidth.high.count,
      highMin: channel.pulseWidth.high.minSamples,
      highMax: channel.pulseWidth.high.maxSamples,
      lowCount: channel.pulseWidth.low.count,
      period: channel.period.count,
      duty: channel.dutyCycle.count,
      precision: channel.precision,
    })),
  };
}

test('item349 16-bit burst: odd valid payload + seq gap records phaseUnknown break and fail-closed views', async () => {
  const { prefix, rest, received } = phaseSessionFixture();
  let injected = false;
  const { session } = await makeSession({
    sampleData: received,
    onRequest({ opcode, seq, fake: fakeApi }) {
      if (opcode !== SKY_OPCODES.LA_READ_BURST || injected) return false;
      injected = true;
      const body = new Uint8Array(8);
      body[0] = received.length; // total read bytes
      body[1] = received.length >> 8;
      fakeApi.transport.pushRaw(encodeSky1Response(opcode, seq, SKY_STATUS.OK, body));
      // Valid 3-byte (odd) SKYL payload, then a seq gap carrying 1 lost byte,
      // then the remaining 21 received bytes.
      fakeApi.transport.pushRaw(encodeSkylFrame(10, prefix));
      fakeApi.transport.pushRaw(encodeSkylFrame(12, rest));
      return true;
    },
  });
  try {
    const started = await session.startBurst({ config: { width: 16, clkSrc: 1, sampleCount: 12 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.value.width, 16);
    assert.equal(started.value.complete, false);
    assert.equal(started.value.phaseUnknown, true);
    assert.ok(started.value.integrity.reasons.includes('seq-gap'));
    assert.ok(started.value.integrity.reasons.includes('phase-unknown'));
    assert.equal(started.value.breaks.length, 1);
    assert.equal(started.value.breaks[0].offsetBytes, 3);
    assert.equal(started.value.breaks[0].phase, 'unknown');
    assert.equal(started.value.breaks[0].phaseUnknown, true);
    assert.ok(started.value.breaks[0].reasons.includes('seq-gap'));
    assert.ok(started.value.breaks[0].reasons.includes('phase-unknown'));

    const measured = session.measure({ channels: [0, 8] });
    assert.equal(measured.ok, true, JSON.stringify(measured));
    const full = phaseCompactMeasure(measured);
    assert.equal(full.complete, false);
    assert.equal(full.phaseUnknown, true);
    assert.ok(full.reasons.includes('phase-unknown'));
    assert.notEqual(full.precision, 'sample');
    assert.equal(full.gaps.length, 1);
    assert.equal(full.gaps[0].phase, 'unknown');
    assert.equal(full.gaps[0].phaseUnknown, true);
    assert.deepEqual(full.segments.map((segment) => [segment.startSample, segment.endSample]), [[0, 1]]);
    for (const channel of full.channels) {
      assert.equal(channel.complete, false);
      assert.ok(channel.reasons.includes('phase-unknown'));
      assert.equal(channel.edges, 0);
      assert.equal(channel.highCount, 0);
      assert.equal(channel.highMin, null);
      assert.equal(channel.highMax, null);
      assert.equal(channel.lowCount, 0);
      assert.equal(channel.period, 0);
      assert.equal(channel.duty, 0);
    }

    const windowed = session.measure({ channels: [0, 8], offsetSamples: 2, sampleCount: 8 });
    assert.equal(windowed.ok, true, JSON.stringify(windowed));
    const windowSummary = phaseCompactMeasure(windowed);
    assert.equal(windowSummary.complete, false);
    assert.ok(windowSummary.reasons.includes('phase-unknown'));
    assert.equal(windowSummary.phaseUnknown, true);
    assert.deepEqual(windowSummary.segments, []);
    assert.deepEqual(windowSummary.channels.map((channel) => channel.highCount), [0, 0]);
    for (const channel of windowSummary.channels) {
      assert.equal(channel.precision, 'unavailable');
    }

    const edges = session.readEdges({ channels: [0, 8], limit: 100 });
    assert.equal(edges.ok, true, JSON.stringify(edges));
    assert.equal(edges.value.complete, false);
    assert.ok(edges.value.completenessReasons.includes('phase-unknown'));
    assert.equal(edges.value.phaseUnknown, true);
    assert.notEqual(edges.value.precision, 'sample');
    assert.deepEqual(edges.value.edges, []);
    assert.ok(edges.value.phaseUnknownRanges.length >= 1);

    const fullPage = session.readSamples({ limit: 100 });
    assert.equal(fullPage.ok, true, JSON.stringify(fullPage));
    assert.equal(fullPage.value.phase, 'unknown');
    assert.equal(fullPage.value.phaseUnknown, true);
    assert.equal(fullPage.value.samplesSuppressed, true);
    assert.deepEqual(fullPage.value.samples, []);
    assert.equal(fullPage.value.sampleCount, 0);
    assert.equal(fullPage.value.complete, false);
    assert.ok(fullPage.value.incompleteReasons.includes('phase-unknown'));
    assert.ok(fullPage.value.completenessReasons.includes('phase-unknown'));

    // Cursor paging recomputes phase from the stored breaks on every page.
    const page1 = session.readSamples({ limit: 2 });
    assert.equal(page1.ok, true, JSON.stringify(page1));
    assert.equal(page1.value.phase, 'known');
    assert.equal(page1.value.phaseUnknown, false);
    assert.deepEqual(page1.value.samples, [0]);
    assert.equal(page1.value.complete, false);
    assert.notEqual(page1.value.nextCursor, null);
    const page2 = session.readSamples({ cursor: page1.value.nextCursor, limit: 6 });
    assert.equal(page2.ok, true, JSON.stringify(page2));
    assert.equal(page2.value.phase, 'unknown');
    assert.equal(page2.value.phaseUnknown, true);
    assert.equal(page2.value.samplesSuppressed, true);
    assert.deepEqual(page2.value.samples, []);
    assert.ok(page2.value.incompleteReasons.includes('phase-unknown'));
  } finally {
    await session.close();
  }
});

test('item349 16-bit stream: odd payload then seq-gap, bad CRC and resync all carry phaseUnknown and cursor paging inherits it', async () => {
  const { prefix, rest } = phaseSessionFixture();
  const cases = [
    {
      label: 'seq-gap',
      expectedReason: 'seq-gap',
      send(fake) {
        fake.emitStream(prefix, { chunkSize: 3 });
        fake.setDataSeq(fake.nextDataSeq() + 1);
        fake.emitStream(rest, { chunkSize: 500 });
      },
    },
    {
      label: 'bad-header-crc',
      expectedReason: 'bad-header-crc',
      send(fake) {
        fake.emitStream(prefix, { chunkSize: 3 });
        const bad = encodeSkylFrame(fake.nextDataSeq(), new Uint8Array([0, 0, 0, 0]));
        bad[8] ^= 0xff; // corrupt header CRC
        fake.transport.pushRaw(bad);
        fake.emitStream(rest, { chunkSize: 500 });
      },
    },
    {
      label: 'resync',
      expectedReason: 'bad-magic',
      send(fake) {
        fake.emitStream(prefix, { chunkSize: 3 });
        fake.transport.pushRaw(Uint8Array.from([0x53, 0x4b, 0x59]));
        fake.emitStream(rest, { chunkSize: 500 });
      },
    },
  ];
  for (const entry of cases) {
    const { fake, session } = await makeSession();
    try {
      const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 64 } });
      assert.equal(started.ok, true, `${entry.label}: ${JSON.stringify(started)}`);
      entry.send(fake);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, `${entry.label}: ${JSON.stringify(stopped)}`);
      assert.equal(stopped.value.complete, false, entry.label);
      assert.equal(stopped.value.capture.phaseUnknown, true, entry.label);
      assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'), entry.label);
      assert.ok(stopped.value.integrity.reasons.includes(entry.expectedReason), entry.label);
      assert.equal(stopped.value.capture.breaks.length, 1, entry.label);
      const captureBreak = stopped.value.capture.breaks[0];
      assert.equal(captureBreak.offsetBytes, 3, entry.label);
      assert.equal(captureBreak.phase, 'unknown', entry.label);
      assert.equal(captureBreak.phaseUnknown, true, entry.label);
      assert.ok(captureBreak.reasons.includes(entry.expectedReason), entry.label);
      assert.ok(captureBreak.reasons.includes('phase-unknown'), entry.label);

      const measured = session.measure({ channels: [0, 8] });
      assert.equal(measured.ok, true, `${entry.label}: ${JSON.stringify(measured)}`);
      const summary = phaseCompactMeasure(measured);
      assert.equal(summary.complete, false, entry.label);
      assert.equal(summary.phaseUnknown, true, entry.label);
      assert.ok(summary.reasons.includes('phase-unknown'), entry.label);
      assert.notEqual(summary.precision, 'sample', entry.label);
      assert.equal(summary.gaps[0].phaseUnknown, true, entry.label);
      assert.deepEqual(summary.segments.map((segment) => [segment.startSample, segment.endSample]), [[0, 1]], entry.label);
      for (const channel of summary.channels) {
        assert.equal(channel.complete, false, entry.label);
        assert.equal(channel.edges, 0, entry.label);
        assert.equal(channel.highCount, 0, entry.label);
        assert.equal(channel.highMin, null, entry.label);
        assert.equal(channel.period, 0, entry.label);
      }

      const windowed = session.measure({ channels: [0, 8], offsetSamples: 2, sampleCount: 8 });
      assert.equal(windowed.value.complete, false, entry.label);
      assert.ok(windowed.value.completenessReasons.includes('phase-unknown'), entry.label);
      assert.deepEqual(windowed.value.segments, [], entry.label);
      assert.deepEqual(windowed.value.channels.map((channel) => channel.pulseWidth.high.count), [0, 0], entry.label);

      const edges = session.readEdges({ channels: [0, 8], limit: 100 });
      assert.equal(edges.ok, true, `${entry.label}: ${JSON.stringify(edges)}`);
      assert.equal(edges.value.complete, false, entry.label);
      assert.ok(edges.value.completenessReasons.includes('phase-unknown'), entry.label);
      assert.notEqual(edges.value.precision, 'sample', entry.label);
      assert.deepEqual(edges.value.edges, [], entry.label);

      const fullPage = session.readSamples({ limit: 100 });
      assert.equal(fullPage.ok, true, `${entry.label}: ${JSON.stringify(fullPage)}`);
      assert.equal(fullPage.value.phase, 'unknown', entry.label);
      assert.equal(fullPage.value.phaseUnknown, true, entry.label);
      assert.deepEqual(fullPage.value.samples, [], entry.label);
      assert.equal(fullPage.value.complete, false, entry.label);
      assert.ok(fullPage.value.incompleteReasons.includes('phase-unknown'), entry.label);

      const page1 = session.readSamples({ limit: 2 });
      assert.equal(page1.value.phase, 'known', entry.label);
      assert.deepEqual(page1.value.samples, [0], entry.label);
      assert.equal(page1.value.phaseUnknown, false, entry.label);
      const page2 = session.readSamples({ cursor: page1.value.nextCursor, limit: 6 });
      assert.equal(page2.value.phase, 'unknown', entry.label);
      assert.equal(page2.value.phaseUnknown, true, entry.label);
      assert.deepEqual(page2.value.samples, [], entry.label);
      assert.ok(page2.value.incompleteReasons.includes('phase-unknown'), entry.label);
    } finally {
      await session.close();
    }
  }
});

test('item349 16-bit stream readEdges cursor pages inherit phaseUnknown after an earlier break', async () => {
  // Trusted prefix: 0x0000, 0x0001, 0x0000 (ch0 rising@1, falling@2), sent as
  // two odd 3-byte SKYL payloads; then a seq gap after offset 6 and a tainted
  // suffix so the break lies before later cursor pages.
  const prefixBytes = Uint8Array.from([
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
  ]);
  const suffixBytes = Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd]);
  const { fake, session } = await makeSession();
  try {
    await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 64 } });
    fake.emitStream(prefixBytes.subarray(0, 3), { chunkSize: 3 });
    fake.emitStream(prefixBytes.subarray(3, 6), { chunkSize: 3 });
    fake.setDataSeq(fake.nextDataSeq() + 1);
    fake.emitStream(suffixBytes, { chunkSize: 500 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.capture.breaks.length, 1);
    assert.equal(stopped.value.capture.breaks[0].offsetBytes, 6);
    assert.equal(stopped.value.capture.breaks[0].phaseUnknown, true);

    const page1 = session.readEdges({ channels: [0], limit: 1 });
    assert.equal(page1.ok, true, JSON.stringify(page1));
    assert.equal(page1.value.complete, false);
    assert.ok(page1.value.completenessReasons.includes('phase-unknown'));
    assert.deepEqual(page1.value.edges.map((edge) => [edge.sampleIndex, edge.direction]), [[1, 'rising']]);
    assert.equal(page1.value.hasMore, true);
    assert.notEqual(page1.value.nextCursor, null);

    const page2 = session.readEdges({ channels: [0], cursor: page1.value.nextCursor, limit: 10 });
    assert.equal(page2.ok, true, JSON.stringify(page2));
    assert.equal(page2.value.complete, false);
    assert.ok(page2.value.completenessReasons.includes('phase-unknown'));
    assert.equal(page2.value.phaseUnknown, true);
    assert.deepEqual(page2.value.edges.map((edge) => [edge.sampleIndex, edge.direction]), [[2, 'falling']]);
    assert.equal(page2.value.hasMore, false);

    // A cursor positioned inside the phase-unknown suffix must not recover a
    // trusted complete window just because the break precedes the window.
    const laterCursor = encodeEdgeCursor(4, 0, {
      captureId: stopped.value.capture.captureId,
      generation: stopped.value.capture.generation,
      channels: [0],
    });
    const later = session.readEdges({ channels: [0], cursor: laterCursor, limit: 10 });
    assert.equal(later.ok, true, JSON.stringify(later));
    assert.equal(later.value.complete, false);
    assert.ok(later.value.completenessReasons.includes('phase-unknown'));
    assert.equal(later.value.phaseUnknown, true);
    assert.deepEqual(later.value.edges, []);
    assert.equal(later.value.precision, 'unavailable');

    const measureLater = session.measure({ channels: [0], offsetSamples: 3 });
    assert.equal(measureLater.ok, true, JSON.stringify(measureLater));
    assert.equal(measureLater.value.complete, false);
    assert.ok(measureLater.value.completenessReasons.includes('phase-unknown'));
    assert.deepEqual(measureLater.value.segments, []);
  } finally {
    await session.close();
  }
});

/* ─────────────────────── item349 fix2: paging union & strict proofs ─────────────────────── */

function paginateSamplePages(session, limit) {
  const pages = [];
  let cursor = undefined;
  for (let guard = 0; guard < 200; guard += 1) {
    const result = cursor === undefined
      ? session.readSamples({ limit })
      : session.readSamples({ cursor, limit });
    assert.equal(result.ok, true, JSON.stringify(result));
    pages.push(result.value);
    if (result.value.nextCursor === null) return pages;
    cursor = result.value.nextCursor;
  }
  assert.fail(`pagination did not terminate at limit ${limit}`);
}

function expectedPageSampleStart(store, offsetBytes) {
  const stats = store.stats();
  const byteBase = stats.oldestOffset;
  const runs = build16BitPhaseRuns({
    byteLength: stats.bufferedBytes,
    byteBase,
    breaks: store.breaks(),
  }).runs;
  const startRel = offsetBytes - byteBase;
  for (const run of runs) {
    if (!run.phaseKnown || run.alignStartByte === null) continue;
    const firstRel = run.alignStartByte;
    let pairRel = firstRel;
    if (pairRel < startRel) pairRel = firstRel + 2 * Math.ceil((startRel - firstRel) / 2);
    if (pairRel >= startRel && pairRel + 1 < run.endByte) {
      // Sample index of the first decoded pair, anchored on the run's
      // firstAbsoluteSample computed by build16BitPhaseRuns.
      return run.firstAbsoluteSample + (pairRel - firstRel) / 2;
    }
  }
  return null;
}

function assertKnownReanchorPagination(session, limit, expectedSamples) {
  const full = session.readSamples({ limit: 100 });
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.equal(full.value.phase, 'known');
  assert.equal(full.value.phaseUnknown, false);
  assert.equal(full.value.samplesSuppressed, undefined);
  assert.equal(full.value.complete, false);
  assert.deepEqual(full.value.samples, expectedSamples, `full window limit 100`);
  const store = session.currentCapture.store;
  if (full.value.sampleCount > 0) {
    assert.equal(
      full.value.sampleStart,
      expectedPageSampleStart(store, full.value.offsetBytes),
      'full window sampleStart',
    );
  }
  const pages = paginateSamplePages(session, limit);
  const collected = [];
  let offset = full.value.oldestOffset;
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index];
    const label = `limit=${limit} page=${index}`;
    assert.equal(page.offsetBytes, offset, label);
    assert.equal(page.phase, 'known', label);
    assert.equal(page.phaseUnknown, false, label);
    assert.equal(page.samplesSuppressed, undefined, label);
    assert.equal(page.complete, false, label);
    assert.equal(page.sampleCount, page.samples.length, label);
    assert.equal(page.leftoverBytes, page.byteLength - page.sampleCount * 2, label);
    assert.ok(page.byteLength >= 1, label);
    // A 16-bit page may add one byte past `limit` to close its final pair.
    assert.ok(page.byteLength <= limit + 1, label);
    assert.equal(Buffer.from(page.dataBase64, 'base64').length, page.byteLength, label);
    if (page.sampleCount > 0) {
      // sampleStart must be the logical index of the first decoded pair, not a
      // fixed floor(offsetBytes / 2) that misreports odd high-byte page heads.
      const expectedSampleStart = expectedPageSampleStart(store, page.offsetBytes);
      assert.notEqual(expectedSampleStart, null, label);
      assert.equal(page.sampleStart, expectedSampleStart, `${label} sampleStart`);
    } else {
      // No decoded pair: sampleStart is the nominal page sample coordinate.
      assert.equal(page.sampleStart, Math.floor(page.offsetBytes / 2), `${label} empty sampleStart`);
    }
    collected.push(...page.samples);
    offset += page.byteLength;
    if (index === pages.length - 1) {
      assert.equal(page.eof, true, label);
      assert.equal(page.nextOffset, null, label);
      assert.equal(page.nextCursor, null, label);
    } else {
      assert.equal(page.eof, false, label);
      assert.equal(page.nextOffset, offset, label);
      assert.notEqual(page.nextCursor, null, label);
    }
  }
  assert.equal(offset, full.value.newestOffset, `limit=${limit} must cover every buffered byte`);
  assert.deepEqual(collected, expectedSamples, `limit=${limit} union must equal the full window`);
  return pages;
}

async function captureStreamPhase({ prefix, post, proof, reason = 'seq-gap', gap = true }) {
  const { fake, session } = await makeSession();
  try {
    const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 32 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    fake.emitStream(prefix, { chunkSize: prefix.length });
    if (gap) fake.setDataSeq(fake.nextDataSeq() + 1);
    if (proof !== undefined) session.currentCapture.store.addBreak(prefix.length, [reason], proof);
    fake.emitStream(post, { chunkSize: 500 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    return { session, stopped };
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
}

async function captureBurstPhase({ prefix, post, proof, reason = 'seq-gap' }) {
  const sampleData = new Uint8Array(prefix.length + post.length);
  sampleData.set(prefix, 0);
  sampleData.set(post, prefix.length);
  let sessionRef = null;
  let injected = false;
  const { session } = await makeSession({
    sampleData,
    onRequest({ opcode, seq, fake: fakeApi }) {
      if (opcode !== SKY_OPCODES.LA_READ_BURST || injected) return false;
      injected = true;
      const body = new Uint8Array(8);
      body[0] = sampleData.length;
      body[1] = sampleData.length >> 8;
      fakeApi.transport.pushRaw(encodeSky1Response(opcode, seq, SKY_STATUS.OK, body));
      if (proof !== undefined) sessionRef.currentCapture.store.addBreak(prefix.length, [reason], proof);
      fakeApi.transport.pushRaw(encodeSkylFrame(10, prefix));
      fakeApi.transport.pushRaw(encodeSkylFrame(12, post));
      return true;
    },
  });
  sessionRef = session;
  try {
    const started = await session.startBurst({ config: { width: 16, clkSrc: 1, sampleCount: 6 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    return { session, started };
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
}

test('item349 16-bit reanchored readSamples cursor paging union equals full window for limits 1..8 (stream + burst)', async () => {
  const prefix3 = Uint8Array.from([0x00, 0x00, 0x01]);
  const post8 = Uint8Array.from([0x02, 0x00, 0x03, 0x00, 0x04, 0x00, 0x05, 0x00]);
  const prefix4 = Uint8Array.from([0x00, 0x00, 0x02, 0x00]);
  const post8Even = Uint8Array.from([0x03, 0x00, 0x04, 0x00, 0x05, 0x00, 0x06, 0x00]);
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  const streamCases = [
    { label: 'odd loss lost1 @3', prefix: prefix3, post: post8, proof: { lostByteCount: 1 }, expected: [0, 2, 3, 4, 5] },
    { label: 'odd anchor @3', prefix: prefix3, post: post8, proof: { anchor: anchor0 }, expected: [0, 2, 3, 4, 5] },
    { label: 'even loss lost2 @3', prefix: prefix3, post: post8, proof: { lostByteCount: 2 }, expected: [0, 768, 1024, 1280] },
    { label: 'even anchor @4', prefix: prefix4, post: post8Even, proof: { anchor: anchor0 }, expected: [0, 2, 3, 4, 5, 6] },
    { label: 'even loss lost2 @4', prefix: prefix4, post: post8Even, proof: { lostByteCount: 2 }, expected: [0, 2, 3, 4, 5, 6] },
  ];
  for (const entry of streamCases) {
    const { session, stopped } = await captureStreamPhase({ prefix: entry.prefix, post: entry.post, proof: entry.proof });
    try {
      assert.equal(stopped.value.capture.phaseUnknown, false, entry.label);
      assert.equal(stopped.value.capture.breaks.length, 1, entry.label);
      assert.equal(stopped.value.capture.breaks[0].phase, 'known', entry.label);
      assert.equal(stopped.value.capture.breaks[0].phaseUnknown, false, entry.label);
      assert.ok(stopped.value.integrity.reasons.includes('seq-gap'), entry.label);
      assert.ok(!stopped.value.integrity.reasons.includes('phase-unknown'), entry.label);
      for (let limit = 1; limit <= 8; limit += 1) {
        assertKnownReanchorPagination(session, limit, entry.expected);
      }
    } finally {
      await session.close();
    }
  }

  const burstCases = streamCases.filter((entry) => entry.label !== 'even loss lost2 @4');
  for (const entry of burstCases) {
    const { session, started } = await captureBurstPhase({ prefix: entry.prefix, post: entry.post, proof: entry.proof });
    try {
      const summary = started.value;
      assert.equal(summary.width, 16, entry.label);
      assert.equal(summary.phaseUnknown, false, entry.label);
      assert.equal(summary.complete, false, entry.label);
      assert.equal(summary.breaks.length, 1, entry.label);
      assert.equal(summary.breaks[0].offsetBytes, entry.prefix.length, entry.label);
      assert.equal(summary.breaks[0].phase, 'known', entry.label);
      assert.equal(summary.breaks[0].phaseUnknown, false, entry.label);
      assert.ok(summary.integrity.reasons.includes('seq-gap'), entry.label);
      assert.ok(!summary.integrity.reasons.includes('phase-unknown'), entry.label);
      for (let limit = 1; limit <= 8; limit += 1) {
        assertKnownReanchorPagination(session, limit, entry.expected);
      }
    } finally {
      await session.close();
    }
  }
});

test('item349 unproven 16-bit break keeps conservative page semantics while anchored reanchor pages remain exact', async () => {
  const prefix3 = Uint8Array.from([0x00, 0x00, 0x01]);
  const post8 = Uint8Array.from([0x02, 0x00, 0x03, 0x00, 0x04, 0x00, 0x05, 0x00]);
  const { session, stopped } = await captureStreamPhase({ prefix: prefix3, post: post8, proof: undefined });
  try {
    assert.equal(stopped.value.capture.phaseUnknown, true);
    assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'));
    const full = session.readSamples({ limit: 100 });
    assert.equal(full.value.phase, 'unknown');
    assert.equal(full.value.phaseUnknown, true);
    assert.equal(full.value.samplesSuppressed, true);
    assert.deepEqual(full.value.samples, []);
    assert.ok(full.value.incompleteReasons.includes('phase-unknown'));
    // Trusted prefix page stays known; pages touching the tainted suffix stay
    // suppressed with phase-unknown inherited.
    const page1 = session.readSamples({ limit: 2 });
    assert.equal(page1.value.phase, 'known');
    assert.equal(page1.value.phaseUnknown, false);
    assert.equal(page1.value.samplesSuppressed, undefined);
    assert.deepEqual(page1.value.samples, [0]);
    const page2 = session.readSamples({ cursor: page1.value.nextCursor, limit: 6 });
    assert.equal(page2.value.phase, 'unknown');
    assert.equal(page2.value.phaseUnknown, true);
    assert.equal(page2.value.samplesSuppressed, true);
    assert.deepEqual(page2.value.samples, []);
    assert.ok(page2.value.incompleteReasons.includes('phase-unknown'));
    // Cursor pages from offset 0 with limits 1..8 never emit the suffix as
    // trusted known samples: every page overlapping the break is suppressed.
    for (let limit = 1; limit <= 8; limit += 1) {
      const pages = paginateSamplePages(session, limit);
      assert.ok(pages.length >= 1);
      assert.equal(pages[pages.length - 1].eof, true);
      const collected = [];
      for (const page of pages) {
        if (page.phaseUnknown === true) {
          assert.equal(page.phase, 'unknown');
          assert.equal(page.samplesSuppressed, true);
          assert.deepEqual(page.samples, []);
          assert.ok(page.incompleteReasons.includes('phase-unknown'));
        } else {
          assert.equal(page.phase, 'known');
          assert.equal(page.samplesSuppressed, undefined);
          for (const sample of page.samples) assert.equal(sample, 0);
          collected.push(...page.samples);
        }
      }
      // A single unproven break at byte 3 leaves only the trusted prefix
      // sample (offset 0..1); no page may splice suffix bytes into a sample.
      assert.deepEqual(collected, limit <= 3 ? [0] : [], `limit=${limit}`);
      // No page ever returns a suffix value (2..5).
      for (const page of pages) {
        for (const sample of page.samples) assert.equal(sample, 0);
      }
    }
  } finally {
    await session.close();
  }
});

test('item349 malformed, contradictory, reason-mismatched and overflow proof meta fail closed in stream summaries and reads', async () => {
  const prefix3 = Uint8Array.from([0x00, 0x00, 0x01]);
  const post8 = Uint8Array.from([0x02, 0x00, 0x03, 0x00, 0x04, 0x00, 0x05, 0x00]);
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  const invalidMetas = [
    { lostByteCount: 2, lostBytes: 1 },
    { lostByteCount: -1, lostBytes: 1 },
    { lostByteCount: 1e308 },
    { lostByteCount: 9007199254740993 },
    { anchor: { kind: 'frame-start-verified' } },
    { anchor: { kind: 'frame-start-verified', payloadOffsetBytes: 1 } },
    { anchor: anchor0, lostByteCount: 2 },
    { anchor: anchor0, lostByteCount: 1 },
  ];
  const assertFailClosedStream = async (proof, { reason = 'seq-gap', gap = true } = {}) => {
    const label = `${reason}:${JSON.stringify(proof)}`;
    const { session, stopped } = await captureStreamPhase({ prefix: prefix3, post: post8, proof, reason, gap });
    try {
      assert.equal(stopped.value.capture.phaseUnknown, true, label);
      assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'), label);
      assert.equal(stopped.value.capture.breaks.length, 1, label);
      assert.equal(stopped.value.capture.breaks[0].phase, 'unknown', label);
      assert.equal(stopped.value.capture.breaks[0].phaseUnknown, true, label);
      assert.equal(stopped.value.capture.breaks[0].anchor, undefined, label);
      assert.equal(stopped.value.capture.breaks[0].lostByteCount, undefined, label);
      assert.ok(stopped.value.capture.breaks[0].reasons.includes(reason), label);
      assert.ok(stopped.value.capture.breaks[0].reasons.includes('phase-unknown'), label);

      const measured = session.measure({ channels: [0, 8] });
      assert.equal(measured.ok, true, JSON.stringify(measured));
      assert.equal(measured.value.phaseUnknown, true, label);
      assert.equal(measured.value.complete, false, label);
      assert.notEqual(measured.value.precision, 'sample', label);
      assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
      assert.deepEqual(
        measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
        [[0, 1]],
        label,
      );
      for (const channel of measured.value.channels) {
        assert.equal(channel.edgeCount, 0, label);
        assert.equal(channel.pulseWidth.high.count, 0, label);
        assert.notEqual(channel.precision, 'sample', label);
      }
      const edges = session.readEdges({ channels: [0, 8], limit: 100 });
      assert.equal(edges.ok, true, JSON.stringify(edges));
      assert.equal(edges.value.phaseUnknown, true, label);
      assert.deepEqual(edges.value.edges, [], label);
      assert.notEqual(edges.value.precision, 'sample', label);

      const full = session.readSamples({ limit: 100 });
      assert.equal(full.value.phase, 'unknown', label);
      assert.equal(full.value.phaseUnknown, true, label);
      assert.equal(full.value.samplesSuppressed, true, label);
      assert.deepEqual(full.value.samples, [], label);
      assert.ok(full.value.incompleteReasons.includes('phase-unknown'), label);
      const page1 = session.readSamples({ limit: 2 });
      assert.equal(page1.value.phase, 'known', label);
      assert.deepEqual(page1.value.samples, [0], label);
      const page2 = session.readSamples({ cursor: page1.value.nextCursor, limit: 6 });
      assert.equal(page2.value.phase, 'unknown', label);
      assert.equal(page2.value.phaseUnknown, true, label);
      assert.equal(page2.value.samplesSuppressed, true, label);
      assert.deepEqual(page2.value.samples, [], label);
    } finally {
      await session.close();
    }
  };
  for (const meta of invalidMetas) await assertFailClosedStream(meta);
  for (const reason of ['bad-header-crc', 'resync', 'bad-magic', 'bad-length', 'short-frame', 'custom-loss']) {
    await assertFailClosedStream({ lostByteCount: 1 }, { reason, gap: false });
    await assertFailClosedStream({ anchor: anchor0 }, { reason, gap: false });
  }
  // Conflicting proofs merged onto the same offset in the capture store fail closed.
  {
    const { fake, session } = await makeSession();
    try {
      const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 32 } });
      assert.equal(started.ok, true, JSON.stringify(started));
      fake.emitStream(prefix3, { chunkSize: prefix3.length });
      const store = session.currentCapture.store;
      store.addBreak(3, ['seq-gap'], { lostByteCount: 2 });
      store.addBreak(3, ['seq-gap'], { lostByteCount: 1 });
      fake.emitStream(post8, { chunkSize: 500 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.equal(stopped.value.capture.phaseUnknown, true);
      assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'));
      assert.equal(stopped.value.capture.breaks.length, 1);
      assert.equal(stopped.value.capture.breaks[0].phase, 'unknown');
      assert.equal(stopped.value.capture.breaks[0].phaseUnknown, true);
      assert.equal(stopped.value.capture.breaks[0].lostByteCount, undefined);
      const measured = session.measure({ channels: [0, 8] });
      assert.equal(measured.value.phaseUnknown, true);
      assert.deepEqual(
        measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
        [[0, 1]],
      );
      for (const channel of measured.value.channels) {
        assert.equal(channel.edgeCount, 0);
        assert.equal(channel.pulseWidth.high.count, 0);
      }
      const full = session.readSamples({ limit: 100 });
      assert.equal(full.value.phaseUnknown, true);
      assert.equal(full.value.samplesSuppressed, true);
      assert.deepEqual(full.value.samples, []);
    } finally {
      await session.close();
    }
  }

  // Overflow sentinels stay terminal through the session store even with
  // taintToEnd:false and a forged anchor/lost proof.
  for (const proof of [
    { overflow: true, taintToEnd: false, anchor: anchor0 },
    { overflow: true, taintToEnd: false, lostByteCount: 2 },
  ]) {
    const label = JSON.stringify(proof);
    const { session, stopped } = await captureStreamPhase({
      prefix: prefix3,
      post: post8,
      proof,
      reason: BREAK_TABLE_OVERFLOW_REASON,
      gap: false,
    });
    try {
      assert.equal(stopped.value.capture.phaseUnknown, true, label);
      assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'), label);
      assert.equal(stopped.value.capture.breaks.length, 1, label);
      const captureBreak = stopped.value.capture.breaks[0];
      assert.equal(captureBreak.overflow, true, label);
      assert.equal(captureBreak.taintToEnd, true, label);
      assert.equal(captureBreak.phase, 'unknown', label);
      assert.equal(captureBreak.phaseUnknown, true, label);
      assert.equal(captureBreak.anchor, undefined, label);
      assert.equal(captureBreak.lostByteCount, undefined, label);
      assert.ok(captureBreak.reasons.includes(BREAK_TABLE_OVERFLOW_REASON), label);
      assert.ok(captureBreak.reasons.includes('phase-unknown'), label);
      const measured = session.measure({ channels: [0, 8] });
      assert.equal(measured.value.phaseUnknown, true, label);
      assert.notEqual(measured.value.precision, 'sample', label);
      assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
      assert.deepEqual(
        measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
        [[0, 1]],
        label,
      );
      for (const channel of measured.value.channels) {
        assert.equal(channel.edgeCount, 0, label);
        assert.equal(channel.pulseWidth.high.count, 0, label);
        assert.notEqual(channel.precision, 'sample', label);
      }
      const full = session.readSamples({ limit: 100 });
      assert.equal(full.value.phase, 'unknown', label);
      assert.equal(full.value.phaseUnknown, true, label);
      assert.equal(full.value.samplesSuppressed, true, label);
      assert.deepEqual(full.value.samples, [], label);
    } finally {
      await session.close();
    }
  }
});


test('item349 multi-break odd loss then anchor paginates exactly and cursor crosses unknown into anchored suffix', async () => {
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  // All-known multi-break stream: break 3 (odd loss 1) -> break 9 (anchor).
  {
    const prefix = Uint8Array.from([0x00, 0x00, 0x01]);
    const post = Uint8Array.from([
      0x02, 0x00, 0x03, 0x00, 0x04, 0x00,
      0x05, 0x00, 0x06, 0x00, 0x07, 0x00,
    ]);
    const { fake, session } = await makeSession();
    try {
      const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 32 } });
      assert.equal(started.ok, true, JSON.stringify(started));
      session.currentCapture.store.addBreak(3, ['seq-gap'], { lostByteCount: 1 });
      fake.emitStream(prefix, { chunkSize: prefix.length });
      fake.setDataSeq(fake.nextDataSeq() + 1);
      fake.emitStream(post, { chunkSize: 500 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      session.currentCapture.store.addBreak(9, ['bad-frame'], { anchor: anchor0 });
      const stopped = await session.stop();
      assert.equal(stopped.value.capture.phaseUnknown, false);
      assert.equal(stopped.value.capture.breaks.length, 2);
      assert.equal(stopped.value.capture.breaks[0].phase, 'known');
      assert.equal(stopped.value.capture.breaks[0].phaseSource, 'lost-byte-count');
      assert.equal(stopped.value.capture.breaks[1].phase, 'known');
      assert.equal(stopped.value.capture.breaks[1].phaseSource, 'frame-start-verified');
      for (let limit = 1; limit <= 8; limit += 1) {
        assertKnownReanchorPagination(session, limit, [0, 2, 3, 4, 5, 6, 7]);
      }
    } finally {
      await session.close();
    }
  }

  // Unproven break at 3 followed by an anchored run at 8: suppressed pages
  // must stop at the tainted run end so post-anchor samples are never
  // swallowed, and cursor pages crossing into the anchored suffix recover the
  // exact re-paired samples.
  {
    const bytes = Uint8Array.from([
      0x00, 0x00, 0xaa, 0x51, 0x52, 0x53, 0x54, 0x55,
      0x03, 0x00, 0x04, 0x00, 0x05, 0x00, 0x06, 0x00,
    ]);
    const { fake, session } = await makeSession();
    try {
      const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 32 } });
      assert.equal(started.ok, true, JSON.stringify(started));
      const store = session.currentCapture.store;
      store.addBreak(3, ['seq-gap']);
      store.addBreak(8, ['bad-frame'], { anchor: anchor0 });
      fake.emitStream(bytes, { chunkSize: 16 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stopped = await session.stop();
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.equal(stopped.value.capture.phaseUnknown, true);
      assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'));
      assert.equal(stopped.value.capture.breaks.length, 2);
      assert.equal(stopped.value.capture.breaks[0].phase, 'unknown');
      assert.equal(stopped.value.capture.breaks[1].phase, 'known');
      assert.equal(stopped.value.capture.breaks[1].phaseSource, 'frame-start-verified');

      for (let limit = 1; limit <= 8; limit += 1) {
        const pages = paginateSamplePages(session, limit);
        let offset = 0;
        const knownAfterAnchor = [];
        let sawUnknownPage = false;
        let crossedUnknownToKnown = false;
        for (const page of pages) {
          const label = `limit=${limit} offset=${page.offsetBytes}`;
          assert.equal(page.offsetBytes, offset, label);
          offset += page.byteLength;
          assert.ok(page.byteLength >= 1, label);
          if (page.phaseUnknown === true) {
            assert.equal(page.phase, 'unknown', label);
            assert.equal(page.samplesSuppressed, true, label);
            assert.deepEqual(page.samples, [], label);
            assert.ok(page.incompleteReasons.includes('phase-unknown'), label);
            assert.ok(page.offsetBytes < 8, label);
            sawUnknownPage = true;
          } else {
            assert.equal(page.phase, 'known', label);
            assert.equal(page.samplesSuppressed, undefined, label);
            assert.equal(page.sampleCount, page.samples.length, label);
            assert.equal(page.leftoverBytes, page.byteLength - page.sampleCount * 2, label);
            for (const sample of page.samples) {
              assert.ok([0, 3, 4, 5, 6].includes(sample), `${label}: unexpected sample ${sample}`);
            }
            if (sawUnknownPage) crossedUnknownToKnown = true;
            if (page.offsetBytes >= 8) knownAfterAnchor.push(...page.samples);
          }
        }
        assert.equal(offset, bytes.length, `limit=${limit} byte coverage`);
        assert.equal(pages[pages.length - 1].eof, true);
        assert.equal(crossedUnknownToKnown, true, `limit=${limit} cursor must cross into the anchored run`);
        // Every page whose start lies at/after the anchor recovers the exact
        // re-paired samples in order, with no sample swallowed by a
        // suppressed page that crossed the tainted/anchored boundary.
        assert.deepEqual(knownAfterAnchor, [3, 4, 5, 6], `limit=${limit} post-anchor samples`);
      }
    } finally {
      await session.close();
    }
  }
});

test('item349 round2 sampleStart follows the first decoded pair at odd page heads (stream + burst)', async () => {
  const prefix3 = Uint8Array.from([0x00, 0x00, 0x01]);
  const post8 = Uint8Array.from([0x02, 0x00, 0x03, 0x00, 0x04, 0x00, 0x05, 0x00]);
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  const expectedPage = { offsetBytes: 3, byteLength: 3, sampleStart: 2, samples: [768], nextOffset: 6 };
  const expectedLimitThree = [
    { offsetBytes: 0, byteLength: 3, sampleStart: 0, samples: [0], nextOffset: 3, eof: false },
    { ...expectedPage, eof: false },
    { offsetBytes: 6, byteLength: 4, sampleStart: 3, samples: [1024, 1280], nextOffset: 10, eof: false },
    { offsetBytes: 10, byteLength: 1, sampleStart: 5, samples: [], nextOffset: null, eof: true },
  ];
  const checkLimitThree = (session, label) => {
    const pages = paginateSamplePages(session, 3);
    assert.equal(pages.length, expectedLimitThree.length, label);
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index];
      const expected = expectedLimitThree[index];
      const pageLabel = `${label} page=${index}`;
      assert.equal(page.offsetBytes, expected.offsetBytes, pageLabel);
      assert.equal(page.byteLength, expected.byteLength, pageLabel);
      assert.equal(page.sampleStart, expected.sampleStart, pageLabel);
      assert.deepEqual(page.samples, expected.samples, pageLabel);
      assert.equal(page.sampleCount, expected.samples.length, pageLabel);
      assert.equal(page.nextOffset, expected.nextOffset, pageLabel);
      assert.equal(page.eof, expected.eof, pageLabel);
    }
    const stats = session.currentCapture.store.stats();
    const runs = build16BitPhaseRuns({
      byteLength: stats.bufferedBytes,
      byteBase: stats.oldestOffset,
      breaks: session.currentCapture.store.breaks(),
    }).runs;
    const reanchorRun = runs.find((run) => run.startByte === 3);
    assert.equal(reanchorRun.phaseKnown, true, label);
    assert.equal(reanchorRun.alignStartByte, 4, label);
    assert.equal(reanchorRun.firstAbsoluteSample, 2, label);
    // Offset 3 is an orphan high byte; the offset-3 page starts at the run's
    // firstAbsoluteSample (2), not at floor(3 / 2) = 1.
    assert.equal(pages[1].sampleStart, reanchorRun.firstAbsoluteSample, label);
    assert.equal(pages[2].sampleStart, reanchorRun.firstAbsoluteSample + 1, label);
  };

  for (const kind of ['stream', 'burst']) {
    const captured = kind === 'stream'
      ? await captureStreamPhase({ prefix: prefix3, post: post8, proof: { lostByteCount: 2 } })
      : await captureBurstPhase({ prefix: prefix3, post: post8, proof: { lostByteCount: 2 } });
    try {
      checkLimitThree(captured.session, `lost2@3 ${kind}`);

      // Mixed cursor limits 1,1,2,3: the offset-3 page decodes its first pair
      // at byte 4 and reports sampleStart 2.
      const sequence = [];
      let cursor = null;
      for (const limit of [1, 1, 2, 3]) {
        const result = cursor === null
          ? captured.session.readSamples({ limit })
          : captured.session.readSamples({ cursor, limit });
        assert.equal(result.ok, true, JSON.stringify(result));
        sequence.push(result.value);
        cursor = result.value.nextCursor;
      }
      assert.deepEqual(sequence.map((page) => ({
        offsetBytes: page.offsetBytes,
        sampleStart: page.sampleStart,
        samples: page.samples,
        nextOffset: page.nextOffset,
      })), [
        { offsetBytes: 0, sampleStart: 0, samples: [0], nextOffset: 2 },
        { offsetBytes: 2, sampleStart: 1, samples: [], nextOffset: 3 },
        { offsetBytes: 3, sampleStart: 2, samples: [768], nextOffset: 6 },
        { offsetBytes: 6, sampleStart: 3, samples: [1024, 1280], nextOffset: 10 },
      ], `mixed cursor 1,1,2,3 ${kind}`);

      // Mixed cursor limits 1,1,1,2 crosses the orphan high byte at offset 3
      // and decodes its first pair at byte 4; the empty odd page keeps the
      // nominal page sample coordinate.
      const mixed = [];
      let mixedCursor = null;
      for (const limit of [1, 1, 1, 2]) {
        const result = mixedCursor === null
          ? captured.session.readSamples({ limit })
          : captured.session.readSamples({ cursor: mixedCursor, limit });
        assert.equal(result.ok, true, JSON.stringify(result));
        mixed.push(result.value);
        mixedCursor = result.value.nextCursor;
      }
      assert.deepEqual(mixed.map((page) => [page.offsetBytes, page.sampleStart, page.samples]), [
        [0, 0, [0]],
        [2, 1, []],
        [3, 1, []],
        [4, 2, [768]],
      ], `mixed cursor 1,1,1,2 ${kind}`);
    } finally {
      await captured.session.close();
    }
  }

  // Odd/even phase combinations: odd loss at 3, anchor at 3, even loss at 3,
  // anchor at 4 and even loss at 4 all paginate with sampleStart anchored to
  // build16BitPhaseRuns firstAbsoluteSample for limits 1..8 (stream + burst).
  const prefix4 = Uint8Array.from([0x00, 0x00, 0x02, 0x00]);
  const post8Even = Uint8Array.from([0x03, 0x00, 0x04, 0x00, 0x05, 0x00, 0x06, 0x00]);
  const combinations = [
    { label: 'lost1@3', prefix: prefix3, post: post8, proof: { lostByteCount: 1 }, expected: [0, 2, 3, 4, 5] },
    { label: 'anchor@3', prefix: prefix3, post: post8, proof: { anchor: anchor0 }, expected: [0, 2, 3, 4, 5] },
    { label: 'lost2@3', prefix: prefix3, post: post8, proof: { lostByteCount: 2 }, expected: [0, 768, 1024, 1280] },
    { label: 'anchor@4', prefix: prefix4, post: post8Even, proof: { anchor: anchor0 }, expected: [0, 2, 3, 4, 5, 6] },
    { label: 'lost2@4', prefix: prefix4, post: post8Even, proof: { lostByteCount: 2 }, expected: [0, 2, 3, 4, 5, 6] },
  ];
  for (const entry of combinations) {
    for (const kind of ['stream', 'burst']) {
      if (kind === 'burst' && entry.label === 'lost2@4') continue;
      const captured = kind === 'stream'
        ? await captureStreamPhase({ prefix: entry.prefix, post: entry.post, proof: entry.proof })
        : await captureBurstPhase({ prefix: entry.prefix, post: entry.post, proof: entry.proof });
      try {
        for (let limit = 1; limit <= 8; limit += 1) {
          assertKnownReanchorPagination(captured.session, limit, entry.expected);
        }
        // Every page that begins exactly at a known run's alignStartByte
        // reports that run's firstAbsoluteSample.
        const store = captured.session.currentCapture.store;
        const stats = store.stats();
        const runs = build16BitPhaseRuns({
          byteLength: stats.bufferedBytes,
          byteBase: stats.oldestOffset,
          breaks: store.breaks(),
        }).runs.filter((run) => run.phaseKnown && run.alignStartByte !== null && run.firstAbsoluteSample !== null);
        const pages = paginateSamplePages(captured.session, 1);
        for (const page of pages) {
          if (page.sampleCount === 0) continue;
          const pageRel = page.offsetBytes - stats.oldestOffset;
          for (const run of runs) {
            if (pageRel === run.alignStartByte) {
              assert.equal(page.sampleStart, run.firstAbsoluteSample, `${entry.label} ${kind} limit=1 offset=${page.offsetBytes}`);
            }
          }
        }
      } finally {
        await captured.session.close();
      }
    }
  }
});

test('item349 round2 stream out-of-order conflicting proofs stay phase-unknown and readSamples never emits known samples', async () => {
  const bytes = new Uint8Array(24);
  // Non-zero suffix bytes so a leaked known sample from the tainted suffix
  // (offsets 10..23) is distinguishable from trusted prefix zeros.
  bytes.fill(0x5a, 10);
  const { fake, session } = await makeSession();
  try {
    const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 32 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    const store = session.currentCapture.store;
    store.addBreak(10, ['seq-gap'], { lostByteCount: 2 });
    store.addBreak(3, ['seq-gap'], { lostByteCount: 1 });
    store.addBreak(10, ['seq-gap'], { lostByteCount: 1 });
    fake.emitStream(bytes, { chunkSize: 500 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await session.stop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.value.capture.phaseUnknown, true);
    assert.ok(stopped.value.integrity.reasons.includes('phase-unknown'));
    assert.equal(stopped.value.capture.breaks.length, 2);
    assert.deepEqual(stopped.value.capture.breaks.map((entry) => entry.offsetBytes), [3, 10]);
    assert.equal(stopped.value.capture.breaks[0].phase, 'known');
    assert.equal(stopped.value.capture.breaks[0].phaseUnknown, false);
    assert.equal(stopped.value.capture.breaks[1].phase, 'unknown');
    assert.equal(stopped.value.capture.breaks[1].phaseUnknown, true);
    assert.equal(stopped.value.capture.breaks[1].lostByteCount, undefined);
    assert.equal(stopped.value.capture.breaks[1].anchor, undefined);

    const measured = session.measure({ channels: [0, 8] });
    assert.equal(measured.ok, true, JSON.stringify(measured));
    assert.equal(measured.value.phaseUnknown, true);
    assert.equal(measured.value.complete, false);
    assert.equal(measured.value.precision, 'partial');
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'));
    assert.deepEqual(
      measured.value.segments.map((segment) => [segment.startSample, segment.endSample]),
      [[0, 1], [1, 4]],
    );
    for (const channel of measured.value.channels) {
      assert.equal(channel.edgeCount, 0);
      assert.equal(channel.pulseWidth.high.count, 0);
    }
    const edges = session.readEdges({ channels: [0, 8], limit: 100 });
    assert.equal(edges.ok, true, JSON.stringify(edges));
    assert.equal(edges.value.phaseUnknown, true);
    assert.equal(edges.value.precision, 'partial');
    assert.equal(edges.value.edgeCount, 0);
    assert.deepEqual(edges.value.edges, []);

    const full = session.readSamples({ limit: 100 });
    assert.equal(full.ok, true, JSON.stringify(full));
    assert.equal(full.value.phase, 'unknown');
    assert.equal(full.value.phaseUnknown, true);
    assert.equal(full.value.samplesSuppressed, true);
    assert.deepEqual(full.value.samples, []);
    assert.equal(full.value.sampleCount, 0);
    assert.equal(full.value.complete, false);
    assert.ok(full.value.incompleteReasons.includes('phase-unknown'));
    assert.equal(full.value.capture.phaseUnknown, true);

    // Pagination never returns known samples from the tainted suffix (offset
    // 10 onward); pages touching it are suppressed phase-unknown.
    for (let limit = 1; limit <= 8; limit += 1) {
      const pages = paginateSamplePages(session, limit);
      assert.equal(pages[pages.length - 1].eof, true, `limit=${limit}`);
      let offset = 0;
      for (const page of pages) {
        const label = `limit=${limit} offset=${page.offsetBytes}`;
        assert.equal(page.offsetBytes, offset, label);
        offset += page.byteLength;
        if (page.offsetBytes + page.byteLength > 10) {
          assert.equal(page.phase, 'unknown', label);
          assert.equal(page.phaseUnknown, true, label);
          assert.equal(page.samplesSuppressed, true, label);
          assert.deepEqual(page.samples, [], label);
          assert.equal(page.sampleCount, 0, label);
          assert.ok(page.incompleteReasons.includes('phase-unknown'), label);
        } else {
          assert.equal(page.phase, 'known', label);
          assert.equal(page.phaseUnknown, false, label);
          assert.equal(page.samplesSuppressed, undefined, label);
          for (const sample of page.samples) assert.equal(sample, 0, label);
        }
      }
      assert.equal(offset, bytes.length, `limit=${limit} byte coverage`);
    }
  } finally {
    await session.close();
  }
});

test('item349 round3 copied conflict poison keeps stream and burst sessions phase-unknown after later same-offset proofs', async () => {
  const bytes = new Uint8Array(24);
  // Non-zero suffix bytes so any sample wrongly decoded from the tainted
  // suffix (offset 10 onward) would differ from the trusted zero prefix.
  bytes.fill(0x5a, 10);
  const anchor0 = { kind: 'frame-start-verified', payloadOffsetBytes: 0 };
  const proofVariants = [
    ['lostByteCount', { lostByteCount: 1 }],
    ['lostBytes', { lostBytes: 1 }],
    ['anchor', { anchor: anchor0 }],
  ];
  const poisonedExport = () => {
    const source = createBreakTracker();
    source.add(10, 'seq-gap', { lostByteCount: 2 });
    source.add(10, 'seq-gap', { lostByteCount: 1 });
    const exported = source.list();
    assert.equal(exported.length, 1);
    assert.equal(exported[0].proofInvalid, true);
    assert.equal(exported[0].anchor, undefined);
    assert.equal(exported[0].lostByteCount, undefined);
    return exported;
  };
  const assertSessionFailClosed = (session, capture, integrity, label) => {
    assert.equal(capture.complete, false, label);
    assert.equal(capture.phaseUnknown, true, label);
    assert.ok(Array.isArray(integrity.reasons) && integrity.reasons.includes('phase-unknown'), label);
    assert.equal(capture.breaks.length, 1, label);
    const breakEntry = capture.breaks[0];
    assert.equal(breakEntry.offsetBytes, 10, label);
    assert.equal(breakEntry.phase, 'unknown', label);
    assert.equal(breakEntry.phaseUnknown, true, label);
    assert.equal(breakEntry.phaseSource, 'unproven', label);
    assert.equal(breakEntry.lostByteCount, undefined, label);
    assert.equal(breakEntry.anchor, undefined, label);
    assert.ok(breakEntry.reasons.includes('seq-gap'), label);
    assert.ok(breakEntry.reasons.includes('phase-unknown'), label);

    const measured = session.measure({ channels: [0, 8] });
    assert.equal(measured.ok, true, JSON.stringify(measured));
    assert.equal(measured.value.phaseUnknown, true, label);
    assert.equal(measured.value.complete, false, label);
    assert.notEqual(measured.value.precision, 'sample', label);
    assert.ok(measured.value.completenessReasons.includes('phase-unknown'), label);
    for (const channel of measured.value.channels) {
      assert.notEqual(channel.precision, 'sample', label);
      assert.equal(channel.edgeCount, 0, label);
    }

    const edges = session.readEdges({ channels: [0, 8], limit: 100 });
    assert.equal(edges.ok, true, JSON.stringify(edges));
    assert.equal(edges.value.phaseUnknown, true, label);
    assert.notEqual(edges.value.precision, 'sample', label);
    assert.ok(edges.value.completenessReasons.includes('phase-unknown'), label);
    assert.equal(edges.value.edgeCount, 0, label);
    assert.deepEqual(edges.value.edges, [], label);

    const full = session.readSamples({ limit: 100 });
    assert.equal(full.ok, true, JSON.stringify(full));
    assert.equal(full.value.phase, 'unknown', label);
    assert.equal(full.value.phaseUnknown, true, label);
    assert.equal(full.value.samplesSuppressed, true, label);
    assert.deepEqual(full.value.samples, [], label);
    assert.equal(full.value.sampleCount, 0, label);
    assert.equal(full.value.complete, false, label);
    assert.ok(full.value.incompleteReasons.includes('phase-unknown'), label);

    // No pagination limit may decode a sample from the tainted suffix.
    for (let limit = 1; limit <= 8; limit += 1) {
      const pages = paginateSamplePages(session, limit);
      assert.equal(pages[pages.length - 1].eof, true, `${label} limit=${limit}`);
      let offset = 0;
      for (const page of pages) {
        const pageLabel = `${label} limit=${limit} offset=${page.offsetBytes}`;
        assert.equal(page.offsetBytes, offset, pageLabel);
        offset += page.byteLength;
        for (const sample of page.samples) assert.equal(sample, 0, pageLabel);
        if (page.offsetBytes + page.byteLength > 10) {
          assert.equal(page.phase, 'unknown', pageLabel);
          assert.equal(page.phaseUnknown, true, pageLabel);
          assert.equal(page.samplesSuppressed, true, pageLabel);
          assert.deepEqual(page.samples, [], pageLabel);
          assert.equal(page.sampleCount, 0, pageLabel);
          assert.ok(page.incompleteReasons.includes('phase-unknown'), pageLabel);
        } else {
          assert.equal(page.phase, 'known', pageLabel);
          assert.equal(page.phaseUnknown, false, pageLabel);
          assert.equal(page.samplesSuppressed, undefined, pageLabel);
        }
      }
      assert.equal(offset, bytes.length, `${label} limit=${limit} byte coverage`);
    }
  };

  for (const [proofLabel, proof] of proofVariants) {
    // Stream session: copy the exported conflict into the capture store via
    // the same addBreak(offset, reasons, entry) shape the production copy
    // path uses, then write a later same-offset proof before bytes arrive.
    {
      const { fake, session } = await makeSession();
      try {
        const started = await session.startStream({ config: { width: 16, clkSrc: 1, sampleCount: 32 } });
        assert.equal(started.ok, true, JSON.stringify(started));
        const store = session.currentCapture.store;
        for (const entry of poisonedExport()) store.addBreak(entry.offsetBytes, entry.reasons, entry);
        store.addBreak(10, 'seq-gap', proof);
        fake.emitStream(bytes, { chunkSize: 500 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        const stopped = await session.stop();
        assert.equal(stopped.ok, true, JSON.stringify(stopped));
        assertSessionFailClosed(
          session,
          stopped.value.capture,
          stopped.value.integrity,
          `stream:${proofLabel}`,
        );
      } finally {
        await session.close();
      }
    }

    // Burst session: inject the copied conflict and later proof into the
    // capture store during the burst readback before the data frames arrive.
    {
      let sessionRef = null;
      let injected = false;
      const { session } = await makeSession({
        sampleData: bytes,
        onRequest({ opcode, seq, fake: fakeApi }) {
          if (opcode !== SKY_OPCODES.LA_READ_BURST || injected) return false;
          injected = true;
          const body = new Uint8Array(8);
          body[0] = bytes.length;
          body[1] = bytes.length >> 8;
          fakeApi.transport.pushRaw(encodeSky1Response(opcode, seq, SKY_STATUS.OK, body));
          const store = sessionRef.currentCapture.store;
          for (const entry of poisonedExport()) store.addBreak(entry.offsetBytes, entry.reasons, entry);
          store.addBreak(10, 'seq-gap', proof);
          fakeApi.transport.pushRaw(encodeSkylFrame(10, bytes.subarray(0, 3)));
          fakeApi.transport.pushRaw(encodeSkylFrame(11, bytes.subarray(3)));
          return true;
        },
      });
      sessionRef = session;
      try {
        const started = await session.startBurst({ config: { width: 16, clkSrc: 1, sampleCount: 12 } });
        assert.equal(started.ok, true, JSON.stringify(started));
        assert.equal(injected, true);
        assertSessionFailClosed(
          session,
          started.value,
          started.value.integrity,
          `burst:${proofLabel}`,
        );
      } finally {
        await session.close();
      }
    }
  }
});
