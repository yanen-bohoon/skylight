import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  classifyReadBurstResult,
  crc32c,
  createSeqTracker,
  decodeControlStatus,
  decodeHelloCaps,
  decodeLaConfig,
  decodeLaReadBurst,
  decodeLaStatus,
  decodeSkylFrame,
  decodeSky1Frame,
  decodeSky1Response,
  decodeStartResponseBody,
  encodeLaConfig,
  encodeLaReadBurst,
  encodeLaStatus,
  encodeSkylFrame,
  encodeSky1Response,
  encodeSky1Frame,
  buildSky1Request,
  LogicStreamParser,
  sky1FrameCrc,
  validateLaConfig,
  validateReadBurst,
  validateReadBurstHost,
} from '../host/logic-codec.js';
import {
  LA_STATE,
  LA_STATUS_FIELDS,
  LA_STAT_FLAGS,
  SKYL_HEADER_LEN,
  SKY_HEADER_LEN,
  SKY_KIND_REQUEST,
  SKY_KIND_RESPONSE,
  SKY_OPCODES,
  SKY_STATUS,
  SKY_STATUS_NAMES,
} from '../host/logic-contract.js';

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/logic/skylight-probe-sanitized.json'), 'utf8'));

test('CRC32C Castagnoli vector and full-frame SKY1 CRC semantics', () => {
  assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283);
  const payload = Uint8Array.from([1, 2, 3, 4]);
  const header = new Uint8Array(SKY_HEADER_LEN);
  header.set(Buffer.from('SKY1'), 0);
  header[4] = 1; header[5] = 32; header[6] = 2; header[7] = 0;
  header[8] = SKY_OPCODES.LA_CONFIG & 0xff; header[9] = SKY_OPCODES.LA_CONFIG >> 8;
  header[12] = 7; header[16] = payload.length;
  const full = sky1FrameCrc(header, payload, 0);
  const headerOnly = sky1FrameCrc(header, payload, 1);
  assert.notEqual(full, headerOnly, 'header-only flag covers header only');
  assert.equal(full, sky1FrameCrc(header, payload, 0));
  // CRC field zeroed before calculation: changing bytes 28..31 doesn't change computed CRC.
  const header2 = new Uint8Array(header);
  header2.fill(0xaa, 28, 32);
  assert.equal(sky1FrameCrc(header2, payload, 0), full);
});

test('SKY1 request layout is 32-byte LE header with flags/stream_id/timestamp zero', () => {
  const request = encodeSky1Response(SKY_OPCODES.STATUS, 0x11223344, 0, new Uint8Array(0));
  assert.equal(request.length, SKY_HEADER_LEN + 2);
  const decoded = decodeSky1Response(request);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.kind, SKY_KIND_RESPONSE);
  assert.equal(decoded.opcode, SKY_OPCODES.STATUS);
  assert.equal(decoded.seq, 0x11223344);
  assert.equal(decoded.flags, 0);
  assert.equal(decoded.streamId, 0);
  assert.equal(decoded.timestampUs, 0n);
  assert.equal(decoded.headerLen, 32);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.status, 0);
  assert.equal(decoded.payloadLen, 2);
  // Manual LE layout check.
  assert.equal(String.fromCharCode(...request.subarray(0, 4)), 'SKY1');
  assert.equal(request[4], 1);
  assert.equal(request[5], 32);
  assert.equal(request[6], 2);
  assert.equal(request[7], 0);
  assert.equal(request[8], SKY_OPCODES.STATUS);
  assert.equal(request[9], 0);
  assert.equal(request[12], 0x44);
  assert.equal(request[13], 0x33);
  assert.equal(request[14], 0x22);
  assert.equal(request[15], 0x11);
  const requestBuf = Buffer.from(request);
  assert.equal(requestBuf.readUInt32LE(16), 2);
  const zeroed = Buffer.from(request.subarray(0, 32));
  zeroed.fill(0, 28, 32);
  assert.equal(requestBuf.readUInt32LE(28), crc32c(Buffer.concat([zeroed, Buffer.from(request.subarray(32))])));
});

test('SKY1 decoder rejects non-zero flags, stream_id, bad CRC, bad header/length, and preserves status codes', () => {
  const good = encodeSky1Response(SKY_OPCODES.LA_STATUS, 1, SKY_STATUS.BAD_STATE, new Uint8Array(0));
  assert.equal(decodeSky1Response(good).statusName, SKY_STATUS_NAMES[SKY_STATUS.BAD_STATE]);
  const flags = Uint8Array.from(good);
  flags[7] = 1;
  assert.equal(decodeSky1Frame(flags).reason, 'bad-flags');
  const stream = Uint8Array.from(good);
  stream[10] = 1;
  assert.equal(decodeSky1Frame(stream).reason, 'bad-stream-id');
  const badCrc = Uint8Array.from(good);
  badCrc[badCrc.length - 3] ^= 0xff;
  assert.equal(decodeSky1Frame(badCrc).reason, 'bad-crc');
  const badVersion = Uint8Array.from(good);
  badVersion[4] = 2;
  assert.equal(decodeSky1Frame(badVersion).reason, 'bad-version');
  const badLen = encodeSky1Response(SKY_OPCODES.STATUS, 2, 0);
  badLen[16] = 9; // payload_len now disagrees with bytes
  assert.equal(decodeSky1Frame(badLen).reason, 'length-mismatch');
  assert.equal(decodeSky1Frame(good.subarray(0, 10)).reason, 'short-frame');
  assert.equal(decodeSky1Frame(good, { kind: SKY_KIND_REQUEST }).reason, 'kind-mismatch');
  const timestamp = encodeSky1Frame({ opcode: SKY_OPCODES.STATUS, seq: 3, timestampUs: 12345, kind: SKY_KIND_RESPONSE });
  assert.equal(decodeSky1Frame(timestamp).reason, 'bad-timestamp');
});

test('SKY1 control payload limit is 4096 for requests and responses alike', () => {
  const request4096 = buildSky1Request(SKY_OPCODES.LA_CONFIG, 1, new Uint8Array(4096));
  assert.equal(decodeSky1Frame(request4096).ok, true);
  assert.equal(decodeSky1Frame(request4096).payloadLen, 4096);
  assert.throws(() => buildSky1Request(SKY_OPCODES.LA_CONFIG, 1, new Uint8Array(4097)), /4096/);
  const responseBody4094 = encodeSky1Response(SKY_OPCODES.LA_STATUS, 2, 0, new Uint8Array(4094));
  const decoded = decodeSky1Response(responseBody4094);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.payloadLen, 4096);
  assert.equal(decoded.body.length, 4094);
  assert.throws(() => encodeSky1Response(SKY_OPCODES.LA_STATUS, 2, 0, new Uint8Array(4095)), /payload/);
});

test('LA_CONFIG host validation enforces width/clk/flags/pattern/reserved/size/alignment', () => {
  assert.equal(validateLaConfig({ width: 8, clkSrc: 1, sampleCount: 8 }).ok, true);
  assert.equal(validateLaConfig({ width: 16, clkSrc: 0, sampleCount: 2 }).config.bytes, 4);
  const bad = [
    [{ width: 12, clkSrc: 0, sampleCount: 8 }, 'invalid-width'],
    [{ width: 8, clkSrc: 4, sampleCount: 8 }, 'invalid-clk-src'],
    [{ width: 8, clkSrc: 0, sampleCount: 8, flags: 4 }, 'invalid-flags'],
    [{ width: 8, clkSrc: 0, sampleCount: 8, flags: 0x100 }, 'invalid-flags'],
    [{ width: 8, clkSrc: 0, sampleCount: 8, patternMask: 0x100 }, 'invalid-pattern-mask'],
    [{ width: 8, clkSrc: 0, sampleCount: 8, reserved: 1 }, 'reserved-nonzero'],
    [{ width: 16, clkSrc: 0, sampleCount: 3 }, 'invalid-sample-count'],
    [{ width: 8, clkSrc: 0, sampleCount: 2 }, 'capture-not-word-aligned'],
    [{ width: 8, clkSrc: 0, sampleCount: 1_048_577 }, 'capture-too-large'],
    [{ width: 8, clkSrc: 0, sampleCount: 0 }, 'sample-count-zero'],
    [{ width: 16, clkSrc: 0, sampleCount: 1_048_576 }, 'capture-too-large'],
  ];
  for (const [config, reason] of bad) {
    const result = validateLaConfig(config);
    assert.equal(result.ok, false, JSON.stringify(config));
    assert.equal(result.reason, reason, JSON.stringify(config));
  }
  const config = { width: 16, clkSrc: 1, sampleCount: 4, flags: 3, clkParam: 0x12345678, patternMask: 0xabcd };
  const encoded = Buffer.from(encodeLaConfig(config));
  assert.equal(encoded.length, 20);
  assert.equal(encoded[0], 16);
  assert.equal(encoded[1], 1);
  assert.equal(encoded[2], 3);
  assert.equal(encoded[3], 0);
  assert.equal(encoded.readUInt32LE(4), 4);
  assert.equal(encoded.readUInt32LE(8), 0x12345678);
  assert.equal(encoded.readUInt32LE(12), 0xabcd);
  assert.equal(encoded.readUInt32LE(16), 0);
  const decoded = decodeLaConfig(encoded);
  assert.equal(decoded.width, 16);
  assert.equal(decoded.clkSrc, 1);
  assert.equal(decoded.sampleCount, 4);
  assert.equal(decoded.patternMask, 0xabcd);
  assert.equal(decodeLaConfig(new Uint8Array(19)), null);
});

test('LA_READ_BURST bounds, host 16-bit alignment and READ_BURST result classification', () => {
  assert.equal(validateReadBurst({ offset: 0, len: 4 }).ok, true);
  assert.equal(validateReadBurst({ offset: 0, len: 0 }).reason, 'len-zero');
  assert.equal(validateReadBurst({ offset: 1_048_576, len: 4 }).reason, 'offset-out-of-range');
  assert.equal(validateReadBurst({ offset: 1_048_572, len: 8 }).reason, 'range-out-of-bounds');
  assert.equal(validateReadBurstHost({ offset: 0, len: 4, width: 16 }).ok, true);
  assert.equal(validateReadBurstHost({ offset: 1, len: 4, width: 16 }).reason, 'unaligned-16bit');
  assert.equal(validateReadBurstHost({ offset: 0, len: 3, width: 16 }).reason, 'unaligned-16bit');
  assert.equal(validateReadBurstHost({ offset: 1, len: 3, width: 8 }).ok, true);
  const encoded = encodeLaReadBurst(0x01020304, 0x11121314);
  assert.equal(encoded.length, 8);
  assert.deepEqual(decodeLaReadBurst(encoded), { offset: 0x01020304, len: 0x11121314 });
  assert.equal(decodeLaReadBurst(new Uint8Array(7)), null);
  const body = (total, reserved = 0) => {
    const out = Buffer.alloc(8);
    out.writeUInt32LE(total, 0);
    out.writeUInt32LE(reserved, 4);
    return out;
  };
  const truncated = classifyReadBurstResult({ status: SKY_STATUS.OK, body: body(12, 7), offset: 4, len: 16, capturedBytes: 16 });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.total, 12);
  assert.equal(truncated.reserved, 7);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.truncatedBytes, 4);
  const full = classifyReadBurstResult({ status: SKY_STATUS.OK, body: body(16), offset: 0, len: 16, capturedBytes: 16 });
  assert.equal(full.truncated, false);
  assert.equal(classifyReadBurstResult({ status: SKY_STATUS.OK, body: body(99), offset: 0, len: 16, capturedBytes: 16 }).reason, 'total-mismatch');
  assert.equal(classifyReadBurstResult({ status: SKY_STATUS.BAD_REQUEST, body: new Uint8Array(0), offset: 16, len: 4, capturedBytes: 16 }).reason, 'offset-past-captured');
  assert.equal(classifyReadBurstResult({ status: SKY_STATUS.OK, body: new Uint8Array(4), offset: 0, len: 4, capturedBytes: 8 }).reason, 'short-read-body');
});

test('LaStatus is 80 bytes of 20 u32 LE fields and preserves all integrity counters', () => {
  assert.equal(LA_STATUS_FIELDS.length, 20);
  const status = {
    state: LA_STATE.STREAM_STOPPED, width: 16, clk_src: 1, sample_count_req: 8,
    samples_captured: 8, bytes_captured: 16, capture_cycles: 0xffffffff, pssi_ovr_count: 2,
    dma_error_count: 3, stream_bytes_sent: 16, stream_chunks: 1, stream_dropped_bytes: 4,
    dma_ht_count: 5, dma_tc_count: 6, flags: LA_STAT_FLAGS.COMPLETE | LA_STAT_FLAGS.OVR,
    pattern_mask: 0xffff, clk_actual_hz: 1_000_000, read_bytes_sent: 16, reserved0: 0, reserved1: 0,
  };
  const body = encodeLaStatus(status);
  assert.equal(body.length, 80);
  assert.deepEqual(decodeLaStatus(body), status);
  assert.equal(decodeLaStatus(new Uint8Array(79)), null);
  const start = decodeStartResponseBody(SKY_OPCODES.LA_START_BURST, SKY_STATUS.BAD_STATE, body);
  assert.equal(start.laStatus.state, LA_STATE.STREAM_STOPPED);
  assert.equal(decodeStartResponseBody(SKY_OPCODES.LA_START_BURST, SKY_STATUS.OK, new Uint8Array(0)).laStatus, null);
  const hello = decodeHelloCaps(Uint8Array.from([1, 2, 3, 0, 7, 0, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual(hello.firmwareVersion, [1, 2, 3, 0]);
  assert.equal(hello.features, 7);
  assert.equal(hello.maxControlPayload, 4096);
  assert.equal(decodeHelloCaps(new Uint8Array(19)), null);
  const ctrl = Buffer.alloc(16);
  ctrl.writeUInt32LE(1, 0); ctrl.writeUInt32LE(2, 4); ctrl.writeUInt32LE(3, 8); ctrl.writeUInt32LE(4, 12);
  assert.deepEqual(decodeControlStatus(ctrl), { accepted: 1, invalid: 2, crcErrors: 3, timeout: 4 });
  assert.equal(decodeControlStatus(new Uint8Array(15)), null);
});

test('sanitized device fixture validates and config round-trips', () => {
  const checked = validateLaConfig(fixture.config);
  assert.equal(checked.ok, true);
  assert.equal(checked.config.bytes, fixture.expected.bytes);
  const bytes = Buffer.from(fixture.sampleHex, 'hex');
  assert.equal(bytes.length, fixture.expected.bytes);
});

test('SKYL header CRC covers only bytes 0..8 and payload has no software CRC', () => {
  const payload = Uint8Array.from({ length: 10 }, (_, i) => i);
  const frame = encodeSkylFrame(0xabcd, payload);
  const fbuf = Buffer.from(frame);
  assert.equal(frame.length, SKYL_HEADER_LEN + 10);
  assert.equal(frame[0], 0x53); assert.equal(frame[1], 0x4b); assert.equal(frame[2], 0x59); assert.equal(frame[3], 0x4c);
  assert.equal(fbuf.readUInt16LE(4), 0xabcd);
  assert.equal(fbuf.readUInt16LE(6), 10);
  assert.equal(fbuf.readUInt32LE(8), crc32c(frame.subarray(0, 8)));
  const decoded = decodeSkylFrame(frame);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.payloadProtectedBySoftwareCrc, false);
  assert.deepEqual([...decoded.payload], [...payload]);
  // Payload bit flip is not detected by the header-only CRC (protocol fact).
  const flipped = Uint8Array.from(frame);
  flipped[flipped.length - 1] ^= 0xff;
  assert.equal(decodeSkylFrame(flipped).ok, true);
  // Sequence is not part of CRC semantics beyond header bytes 0..8.
  assert.equal(encodeSkylFrame(1, new Uint8Array(0)).length, 12);
  assert.equal(decodeSkylFrame(encodeSkylFrame(1, new Uint8Array(0))).payloadLen, 0);
  assert.throws(() => encodeSkylFrame(1, new Uint8Array(501)), /500/);
  const tooLong = Buffer.from(encodeSkylFrame(1, new Uint8Array(0)));
  tooLong.writeUInt16LE(501, 6);
  assert.equal(decodeSkylFrame(tooLong).reason, 'bad-length');
  const badCrc = encodeSkylFrame(1, new Uint8Array(0));
  badCrc[8] ^= 1;
  assert.equal(decodeSkylFrame(badCrc).reason, 'bad-header-crc');
  assert.equal(decodeSkylFrame(new Uint8Array(11)).reason, 'short-frame');
});

test('mixed stream parser isolates bad frames by cause and resyncs from magic+1 without emitting samples', () => {
  const good1 = encodeSkylFrame(10, Uint8Array.from([1, 2, 3, 4]));
  const badMagicGarbage = Uint8Array.from([0x00, 0x53, 0x4b, 0x00, 0x11, 0x22]);
  const badHeader = encodeSkylFrame(11, Uint8Array.from([5, 6]));
  badHeader[8] ^= 0xff;
  const badLen = Buffer.from(encodeSkylFrame(12, new Uint8Array(0)));
  badLen.writeUInt16LE(501, 6);
  const good2 = encodeSkylFrame(13, Uint8Array.from([7]));
  const control = encodeSky1Response(SKY_OPCODES.LA_STATUS, 9, 0, new Uint8Array(0));
  const stream = Uint8Array.from([...good1, ...badMagicGarbage, ...badHeader, ...badLen, ...good2, ...control]);
  const parser = new LogicStreamParser();
  const events = [];
  for (let index = 0; index < stream.length; index += 1) {
    events.push(...parser.feed(stream.subarray(index, index + 1)));
  }
  events.push(...parser.flush());
  const skyl = events.filter((event) => event.type === 'skyl');
  const sky1 = events.filter((event) => event.type === 'sky1');
  assert.deepEqual(skyl.map((event) => event.seq), [10, 13]);
  assert.deepEqual([...skyl[0].payload], [1, 2, 3, 4]);
  assert.deepEqual([...skyl[1].payload], [7]);
  assert.equal(sky1.length, 1);
  assert.equal(sky1[0].opcode, SKY_OPCODES.LA_STATUS);
  assert.equal(parser.counters.badHeaderCrc, 1);
  assert.equal(parser.counters.badLength, 1);
  assert.ok(parser.counters.badMagic >= 1);
  assert.equal(parser.counters.badFrames, parser.counters.badMagic + parser.counters.badLength + parser.counters.badHeaderCrc + parser.counters.shortFrames);
  assert.equal(parser.pendingBytes, 0);
});

test('parser counts short frames on flush and resyncs after bad magic from magic+1', () => {
  const parser = new LogicStreamParser();
  const events = parser.feed(encodeSkylFrame(1, Uint8Array.from([9])).subarray(0, 8));
  assert.equal(events.length, 0);
  const flushed = parser.flush();
  assert.equal(flushed.length, 0);
  assert.equal(parser.counters.shortFrames, 1);
  const parser2 = new LogicStreamParser();
  const frame = encodeSkylFrame(2, Uint8Array.from([42]));
  // A fake magic prefix immediately before the real header: SKYL+1 resync finds real frame.
  const prefix = Uint8Array.from([0x53, 0x4b, 0x59]); // "SKY" partial, would be SKYL if extended
  const out = parser2.feed(Uint8Array.from([...prefix, ...frame]));
  assert.equal(out.filter((event) => event.type === 'skyl').length, 1);
  assert.deepEqual([...out.find((event) => event.type === 'skyl').payload], [42]);
});

test('u16 SKYL seq tracker accepts arbitrary start and only adjacent (prev+1)&0xffff', () => {
  const tracker = createSeqTracker();
  assert.equal(tracker.observe(0xfffe).first, true);
  assert.equal(tracker.observe(0xffff).gap, false);
  // Normal wrap 0xffff -> 0 is accepted with no gap; exactly 65536 lost frames
  // are indistinguishable from this wrap (same u16 value).
  assert.equal(tracker.observe(0).gap, false);
  const gap = tracker.observe(2);
  assert.equal(gap.gap, true);
  assert.equal(gap.event.expectedSeq, 1);
  assert.equal(gap.event.missingFrames, 1);
  assert.equal(gap.event.wrapAmbiguous, false);
  const stats = tracker.stats();
  assert.equal(stats.seqGaps, 1);
  assert.equal(stats.gapFrames, 1);
  const fresh = createSeqTracker();
  assert.equal(fresh.observe(1234).first, true);
  assert.equal(fresh.stats().seqGaps, 0);
});

test('parser exposes per-frame loss snapshots and resync count without changing badFrames sum', () => {
  const parser = new LogicStreamParser();
  const good1 = encodeSkylFrame(10, Uint8Array.from([1, 2]));
  const bad = encodeSkylFrame(11, Uint8Array.from([3]));
  bad[8] ^= 0xff;
  const good2 = encodeSkylFrame(12, Uint8Array.from([4]));
  const events = parser.feed(Uint8Array.from([...good1, ...bad, ...good2]));
  const skyl = events.filter((event) => event.type === 'skyl');
  assert.equal(skyl.length, 2);
  assert.equal(skyl[0].parserCounters.badFrames, 0);
  assert.equal(skyl[0].parserCounters.resyncs, 0);
  assert.equal(skyl[1].parserCounters.badHeaderCrc, 1);
  assert.equal(skyl[1].parserCounters.badFrames, 1);
  assert.equal(skyl[1].parserCounters.resyncs >= 1, true);
  assert.equal(parser.counters.resyncs >= 1, true);
  assert.equal(
    parser.counters.badFrames,
    parser.counters.badMagic + parser.counters.badLength + parser.counters.badHeaderCrc + parser.counters.shortFrames,
  );
  parser.resetCounters();
  assert.equal(parser.counters.resyncs, 0);
  assert.equal(parser.counters.badFrames, 0);
});

test('parser flush turns every truncated header/payload/prefix tail into short-frame + resync with no pending bytes', () => {
  const frame = encodeSkylFrame(11, Uint8Array.from([1, 1, 0]));
  const tails = [
    ['short-header', frame.slice(0, 8)],
    ['full-header-missing-payload', frame.slice(0, 12)],
    ['partial-payload', frame.slice(0, frame.length - 1)],
    ['magic-prefix', Uint8Array.from([0x53, 0x4b, 0x59])],
  ];
  for (const [label, tail] of tails) {
    const parser = new LogicStreamParser();
    const fed = parser.feed(tail);
    assert.equal(fed.length, 0, label);
    assert.ok(parser.pendingBytes > 0, label);
    assert.equal(parser.flush().length, 0, label);
    assert.equal(parser.pendingBytes, 0, label);
    assert.equal(parser.counters.shortFrames, 1, label);
    assert.ok(parser.counters.resyncs >= 1, label);
    assert.equal(
      parser.counters.badFrames,
      parser.counters.badMagic + parser.counters.badLength + parser.counters.badHeaderCrc + parser.counters.shortFrames,
      label,
    );
  }
});

test('sequence tracker counts definite missing frames only and classifies duplicate/out-of-order/forward-jump/wrap ambiguity', () => {
  const cases = [
    { a: 10, b: 10, classification: 'duplicate', missingFrames: null, definite: false, ambiguous: true, wrapAmbiguous: true, legacy: 65535, gapFrames: 0 },
    { a: 10, b: 9, classification: 'out-of-order', missingFrames: null, definite: false, ambiguous: true, wrapAmbiguous: true, legacy: 65534, gapFrames: 0 },
    { a: 10, b: 12, classification: 'forward-jump', missingFrames: 1, definite: true, ambiguous: false, wrapAmbiguous: false, legacy: 1, gapFrames: 1 },
    { a: 10, b: 500, classification: 'forward-jump', missingFrames: 489, definite: true, ambiguous: false, wrapAmbiguous: false, legacy: 489, gapFrames: 489 },
    { a: 10, b: 32778, classification: 'wrap-ambiguous', missingFrames: null, definite: false, ambiguous: true, wrapAmbiguous: true, legacy: 32767, gapFrames: 0 },
  ];
  for (const entry of cases) {
    const tracker = createSeqTracker();
    tracker.observe(entry.a);
    const observed = tracker.observe(entry.b);
    assert.equal(observed.gap, true, `${entry.a}->${entry.b}`);
    assert.equal(observed.classification, entry.classification, `${entry.a}->${entry.b}`);
    assert.equal(observed.event.classification, entry.classification, `${entry.a}->${entry.b}`);
    assert.equal(observed.event.previousSeq, entry.a);
    assert.equal(observed.event.seq, entry.b);
    assert.equal(observed.event.expectedSeq, (entry.a + 1) & 0xffff);
    assert.equal(observed.event.missingFrames, entry.missingFrames, `${entry.a}->${entry.b}`);
    assert.equal(observed.event.missingFramesDefinite, entry.definite, `${entry.a}->${entry.b}`);
    assert.equal(observed.event.wrapAmbiguous, entry.wrapAmbiguous, `${entry.a}->${entry.b}`);
    assert.equal(observed.event.ambiguous, entry.ambiguous, `${entry.a}->${entry.b}`);
    if (entry.ambiguous) assert.equal(typeof observed.event.ambiguity, 'string', `${entry.a}->${entry.b}`);
    else assert.equal(observed.event.ambiguity, null, `${entry.a}->${entry.b}`);
    assert.equal(observed.event.legacyGapFrames, entry.legacy, `${entry.a}->${entry.b}`);
    assert.equal(typeof observed.event.legacyGapFramesMeaning, 'string', `${entry.a}->${entry.b}`);
    const stats = tracker.stats();
    assert.equal(stats.seqGaps, 1);
    assert.equal(stats.gapFrames, entry.gapFrames, `${entry.a}->${entry.b}`);
    assert.equal(stats.sequence.gapFrames, entry.gapFrames, `${entry.a}->${entry.b}`);
    if (!entry.definite) {
      // Duplicate/out-of-order/wrap-ambiguous have no definite missing frames and
      // must not expose the misleading legacy 65535/65534 deltas as gapFrames.
      assert.equal(stats.gapFrames, 0, `${entry.a}->${entry.b}`);
      assert.notEqual(stats.gapFrames, entry.legacy, `${entry.a}->${entry.b}`);
    }
    assert.equal(stats.classificationCounts[entry.classification], 1);
    assert.equal(stats.classificationCounts.duplicate + stats.classificationCounts['out-of-order']
      + stats.classificationCounts['forward-jump'] + stats.classificationCounts['wrap-ambiguous'], 1);
    assert.equal(stats.ambiguousCount, entry.ambiguous ? 1 : 0);
    assert.equal(stats.events[0].classification, entry.classification);
  }

  // Outward duplicate 10->10 and out-of-order 10->9 explicitly report 0
  // definite missing frames, while a later 10->12 forward jump still counts 1.
  for (const [a, b, legacy] of [[10, 10, 65535], [10, 9, 65534]]) {
    const tracker = createSeqTracker();
    tracker.observe(a);
    const observed = tracker.observe(b);
    assert.equal(observed.classification, a === b ? 'duplicate' : 'out-of-order');
    assert.equal(observed.event.missingFrames, null);
    assert.equal(observed.event.legacyGapFrames, legacy);
    const stats = tracker.stats();
    assert.equal(stats.seqGaps, 1);
    assert.equal(stats.gapFrames, 0);
    assert.equal(stats.sequence.gapFrames, 0);
    assert.notEqual(stats.gapFrames, 65535);
    assert.notEqual(stats.gapFrames, 65534);
  }
  const mixed = createSeqTracker();
  mixed.observe(10);
  mixed.observe(10); // duplicate: 0 definite missing
  mixed.observe(9); // out-of-order: 0 definite missing
  mixed.observe(12); // forward jump 9->12: 2 definite missing
  assert.equal(mixed.stats().seqGaps, 3);
  assert.equal(mixed.stats().gapFrames, 2);

  // Normal u16 wrap stays gap-free and contributes no classification.
  const wrap = createSeqTracker();
  wrap.observe(0xffff);
  const wrapped = wrap.observe(0x0000);
  assert.equal(wrapped.gap, false);
  assert.equal(wrapped.classification, undefined);
  const wrapStats = wrap.stats();
  assert.equal(wrapStats.seqGaps, 0);
  assert.equal(wrapStats.gapFrames, 0);
  assert.equal(wrapStats.events.length, 0);
  assert.equal(wrapStats.ambiguousCount, 0);
  assert.deepEqual(wrapStats.classificationCounts, {
    duplicate: 0,
    'out-of-order': 0,
    'forward-jump': 0,
    'wrap-ambiguous': 0,
  });
});
