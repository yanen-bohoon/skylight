import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMK850_COMMAND_IDS,
  EMK850_ENCODERS,
  EMK850_FORBIDDEN_COMMAND_IDS,
  EMK850_MAX_LEN,
  createEmk850Decoder,
  encodeEmk850Command,
  encodeEmk850Frame,
} from '../host/power-emk850-codec.js';
import {
  EMK_VERSION,
  ackFrame,
  concatBytes,
  currentFrame,
  rawFrame,
  versionFrame,
  voltageFrame,
  loadEmkFixture,
  hexBytes,
} from './power-test-helpers.mjs';

const legalFrames = [
  versionFrame(),
  ackFrame(EMK850_COMMAND_IDS.PAUSE),
  ackFrame(EMK850_COMMAND_IDS.RESUME),
  ackFrame(EMK850_COMMAND_IDS.ONE_KEY_START),
  ackFrame(EMK850_COMMAND_IDS.STOP_OUTPUT),
  ackFrame(EMK850_COMMAND_IDS.SET_RATE),
  ackFrame(EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_ENABLE),
  ackFrame(EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_DISABLE),
  currentFrame([100000]),
  currentFrame(Array.from({ length: 14 }, (_, index) => 100000 + index * 1000)),
  voltageFrame([960]),
  voltageFrame(Array.from({ length: 14 }, (_, index) => 960 + index * 10)),
  voltageFrame([0]),
];

function decodeChunks(chunks) {
  const decoder = createEmk850Decoder();
  const out = [];
  for (const chunk of chunks) out.push(...decoder.push(chunk));
  return { out, stats: decoder.stats };
}

test('codec: every legal frame parses identically at every single-byte chunk boundary and one-byte splits', () => {
  for (const frame of legalFrames) {
    const whole = decodeChunks([frame]).out;
    assert.equal(whole.length, 1, 'whole frame should decode as exactly one frame');
    for (let split = 1; split < frame.length; split += 1) {
      const splitResult = decodeChunks([frame.slice(0, split), frame.slice(split)]);
      assert.deepEqual(splitResult.out, whole, `split at ${split} must match`);
      assert.equal(splitResult.stats.dirtyPackets, 0);
    }
    const singleBytes = Array.from(frame, (byte) => Uint8Array.of(byte));
    const byteResult = decodeChunks(singleBytes);
    assert.deepEqual(byteResult.out, whole, 'one byte at a time must match');
    assert.equal(byteResult.stats.badLength, 0);
    assert.equal(byteResult.stats.badTail, 0);
    assert.equal(byteResult.stats.badType, 0);
  }
});

test('codec: version frame decodes measured firmware string', () => {
  const decoder = createEmk850Decoder();
  const frames = decoder.push(versionFrame(EMK_VERSION));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].kind, 'version');
  assert.equal(frames[0].version, EMK_VERSION);
  assert.equal(frames[0].malformedVersion, false);
});

test('codec: sync bytes ED FD inside a bounded payload do not split or resync the frame', () => {
  // int32 0x0000FDED = 65005 -> little-endian bytes ED FD 00 00.
  const frame = currentFrame([65005, 100000]);
  assert.deepEqual(Array.from(frame.slice(4, 8)), [0xED, 0xFD, 0x00, 0x00]);
  const frames = decodeChunks([frame]).out;
  assert.equal(frames.length, 1);
  assert.equal(frames[0].kind, 'current');
  assert.deepEqual(frames[0].samples, [65005, 100000]);
});

test('codec: LEN min/max and overlong recovery keep following valid frames', () => {
  // Min LEN=2 with ACK type lacks the required 1-byte status payload -> bad-length,
  // then the following valid frame resyncs cleanly.
  const minLen = rawFrame(EMK850_COMMAND_IDS.ONE_KEY_START, 2, [], 0);
  assert.equal(minLen.length, 5);
  const afterMin = decodeChunks([minLen, currentFrame([100000])]);
  assert.equal(afterMin.out.length, 1);
  assert.equal(afterMin.out[0].samples[0], 100000);
  assert.equal(afterMin.stats.badLength, 1);
  assert.equal(afterMin.stats.rejects['bad-length'], 1);

  // Overlong LEN=62 (> maxLen 61): rejected before any sample expansion and resyncs.
  const overlong = Uint8Array.from([0xED, 0xFD, 0x3E, 0x62, 1, 2, 3, 4]);
  const afterOverlong = decodeChunks([overlong, voltageFrame([960])]);
  assert.equal(afterOverlong.out.length, 1);
  assert.equal(afterOverlong.out[0].kind, 'voltage');
  assert.ok(afterOverlong.stats.badLength >= 1);
  assert.ok(afterOverlong.stats.discardedBytes >= 1);

  // Max LEN (61 -> total 64 bytes) legal version frame.
  const payload = Array.from(EMK_VERSION.padEnd(EMK850_MAX_LEN - 2, 'x').slice(0, EMK850_MAX_LEN - 2));
  const maxFrame = rawFrame(EMK850_COMMAND_IDS.VERSION_RESPONSE, EMK850_MAX_LEN, payload, 0);
  assert.equal(maxFrame.length, 64);
  const maxDecoded = decodeChunks([maxFrame]);
  assert.equal(maxDecoded.out.length, 1);
  assert.equal(maxDecoded.out[0].kind, 'version');
  assert.equal(maxDecoded.stats.badLength, 0);

  // LEN=1 (< min) rejected and recovers.
  const tooShort = Uint8Array.from([0xED, 0xFD, 0x01, 0x62, 0x00]);
  const afterShort = decodeChunks([tooShort, currentFrame([100000])]);
  assert.equal(afterShort.out.length, 1);
  assert.ok(afterShort.stats.badLength >= 1);
});

test('codec: stream frame count over 14 samples is rejected as bad-length without expansion', () => {
  const raw = Array.from({ length: 15 }, () => 100000);
  const payload = raw.flatMap((value) => [value & 0xFF, (value >>> 8) & 0xFF, (value >>> 16) & 0xFF, (value >>> 24) & 0xFF]);
  // Explicit overlong wire frame (LEN=62 > maxLen) carrying 15 samples.
  const frame = rawFrame(EMK850_COMMAND_IDS.CURRENT_STREAM, 62, payload, 0);
  const result = decodeChunks([frame, currentFrame([100000])]);
  assert.equal(result.out.length, 1);
  assert.equal(result.out[0].samples.length, 1);
  assert.equal(result.stats.rejects['bad-length'], 1);
  assert.equal(result.stats.samples, 1);
});

test('codec: bad tail isolates the whole frame and is counted; legal 0V is kept', () => {
  const dirtyCurrent = rawFrame(EMK850_COMMAND_IDS.CURRENT_STREAM, 6, [100, 0, 0, 0], 0x01);
  const legal = currentFrame([250000]);
  const result = decodeChunks([dirtyCurrent, legal]);
  assert.equal(result.out.length, 1);
  assert.deepEqual(result.out[0].samples, [250000], 'bad-tail frame samples must not be salvaged');
  assert.equal(result.stats.badTail, 1);
  assert.equal(result.stats.rejects['bad-tail'], 1);

  const glitchZeroVoltage = rawFrame(EMK850_COMMAND_IDS.VOLTAGE_STREAM, 6, [0, 0, 0, 0], 0x01);
  const legalZero = voltageFrame([0]);
  const voltageResult = decodeChunks([glitchZeroVoltage, legalZero]);
  assert.equal(voltageResult.out.length, 1, 'the legal 0.00V frame with tail 0 must be kept');
  assert.deepEqual(voltageResult.out[0].samples, [0]);
  assert.equal(voltageResult.stats.zeroVoltageGlitch, 1);
  assert.equal(voltageResult.stats.rejects['zero-voltage-glitch'], 1);
  assert.equal(voltageResult.stats.badTail, 0);
  assert.equal(voltageResult.stats.samples, 1);
});

test('codec: dirty packets and trailing non-zero bytes are counted and never decoded', () => {
  const dirty = Uint8Array.from([0x11, 0x22, 0x33]);
  const frames = concatBytes(dirty, currentFrame([100000]), Uint8Array.from([0x44, 0x55]));
  const decoder = createEmk850Decoder();
  const out = decoder.push(frames);
  assert.equal(out.length, 1);
  assert.equal(decoder.stats.discardedBytes, 5);
  assert.ok(decoder.stats.dirtyPackets >= 2);
  assert.equal(decoder.stats.rejects['dirty-packet'] >= 2, true);
  const beforeFlush = decoder.stats;
  decoder.flush();
  assert.ok(decoder.stats.incomplete >= 0);
  assert.equal(decoder.stats.frames, beforeFlush.frames);
});

test('codec: each dirty run counts once across chunk boundaries and split sync words', () => {
  const dirty = Uint8Array.of(0x11, 0xED, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88);
  const stream = concatBytes(dirty, currentFrame([1]), dirty, voltageFrame([960]));
  const whole = decodeChunks([stream]);
  assert.equal(whole.out.length, 2);
  assert.equal(whole.stats.dirtyPackets, 2);
  assert.equal(whole.stats.rejects['dirty-packet'], 2);
  assert.equal(whole.stats.discardedBytes, 18);
  for (let size = 1; size < stream.length; size += 1) {
    const chunks = [];
    for (let i = 0; i < stream.length; i += size) chunks.push(stream.slice(i, i + size));
    assert.deepEqual(decodeChunks(chunks), whole, `chunk size ${size}`);
  }
});

test('codec: flush counts a trailing ED in the current dirty run and ends the stream', () => {
  const decoder = createEmk850Decoder();
  decoder.push([0x11, 0xED]);
  decoder.flush();
  assert.equal(decoder.stats.dirtyPackets, 1);
  assert.equal(decoder.stats.discardedBytes, 2);
  assert.equal(decoder.stats.incomplete, 1);
  decoder.push([0x22]);
  assert.equal(decoder.stats.dirtyPackets, 2);
});

test('codec: unknown frame type and malformed stream length are rejected structurally', () => {
  const unknownType = rawFrame(0x99, 3, [0x00], 0x00);
  const shortStream = rawFrame(EMK850_COMMAND_IDS.CURRENT_STREAM, 5, [1, 2, 3], 0x00);
  const result = decodeChunks([unknownType, shortStream, voltageFrame([960])]);
  assert.equal(result.out.length, 1);
  assert.equal(result.stats.badType, 1);
  assert.equal(result.stats.badLength, 1);
});

test('codec: command encoder whitelist omits forbidden/dangerous IDs and encodes measured frames', () => {
  assert.equal(encodeEmk850Command('version').bytes.join(','), '237,253,2,16,0');
  assert.equal(encodeEmk850Command('pause').bytes.join(','), '237,253,2,112,0');
  assert.equal(encodeEmk850Command('resume').bytes.join(','), '237,253,2,113,0');
  assert.equal(encodeEmk850Command('stop_output').bytes.join(','), '237,253,2,95,0');
  assert.equal(encodeEmk850Command('set_rate', 100).bytes.join(','), '237,253,4,245,100,0,0');
  assert.equal(encodeEmk850Command('start', { raw: 96, precision: 0 }).bytes.join(','), '237,253,4,115,96,0,0');
  assert.equal(encodeEmk850Command('set_voltage', { raw: 96, precision: 0 }).bytes.join(','), '237,253,4,115,96,0,0');
  assert.equal(encodeEmk850Command('voltage_upload_enable').bytes.join(','), '237,253,2,247,0');
  assert.equal(encodeEmk850Command('voltage_upload_disable').bytes.join(','), '237,253,2,248,0');
  for (const forbidden of ['raw', 'send_raw', 'extended_start', 'fault_info', 'read_status', '0x64', '0xf9', '0xfa', '0x6a']) {
    const encoded = encodeEmk850Command(forbidden);
    assert.equal(encoded.ok, false);
    assert.equal(encoded.error.code, 'power/unsupported');
  }
  const emitted = Object.values(EMK850_ENCODERS).map((encoder) => {
    try { return encoder({ raw: 96, rate: 100 })[3]; } catch { return null; }
  }).filter((id) => typeof id === 'number');
  for (const forbiddenId of EMK850_FORBIDDEN_COMMAND_IDS) {
    assert.equal(emitted.includes(forbiddenId), false, `forbidden id 0x${forbiddenId.toString(16)} must not be encodable`);
  }
  for (const forbiddenId of [0xF9, 0xFA, 0x64, 0x6A, 0xFB, 0xFC]) {
    assert.equal(emitted.includes(forbiddenId), false);
  }
  const ids = Object.fromEntries(Object.entries(EMK850_COMMAND_IDS));
  assert.equal(Object.values(ids).includes(0x6A), false);
  assert.equal(Object.values(ids).includes(0xF9), false);
  assert.equal(Object.values(ids).includes(0xFA), false);
  assert.equal(Object.values(ids).includes(0x64), false);
});


test('fixture replay: sanitized capture-derived fixture frames decode deterministically', () => {
  const fixture = loadEmkFixture();
  assert.equal(fixture.schema, 'skylight.power.fixture.v1');
  assert.equal(EMK_VERSION.includes('29004800'), false);

  const versionDecoded = decodeChunks([hexBytes(fixture.version.frameHex)]);
  assert.equal(versionDecoded.out.length, 1);
  assert.equal(versionDecoded.out[0].kind, 'version');
  assert.equal(versionDecoded.out[0].version, fixture.version.string);

  const pausedChunks = [
    hexBytes(fixture.pausedVersion.staleBeforeHex),
    hexBytes(fixture.pausedVersion.frameHex),
    hexBytes(fixture.pausedVersion.staleAfterHex),
  ];
  assert.equal(Buffer.from(pausedChunks[0]).length, 64);
  assert.equal(Buffer.from(pausedChunks[2]).length, 64);
  const pausedDecoded = decodeChunks(pausedChunks);
  assert.equal(pausedDecoded.out.length, 1);
  assert.equal(pausedDecoded.out[0].version, fixture.version.string);

  const startAck = decodeChunks([hexBytes(fixture.acks.startHex)]);
  assert.equal(startAck.out[0].kind, 'ack');
  assert.equal(startAck.out[0].id, EMK850_COMMAND_IDS.ONE_KEY_START);
  assert.equal(startAck.out[0].status, 0);
  const stopAck = decodeChunks([hexBytes(fixture.acks.stopHex)]);
  assert.equal(stopAck.out[0].id, EMK850_COMMAND_IDS.STOP_OUTPUT);
  assert.equal(stopAck.out[0].status, 0);
  const nack = decodeChunks([hexBytes(fixture.acks.nackStartHex)]);
  assert.equal(nack.out[0].status, 1);

  const current = decodeChunks([hexBytes(fixture.samples.current14.frameHex)]);
  assert.equal(current.out.length, 1);
  assert.deepEqual(current.out[0].samples, fixture.samples.current14.raw);
  const voltage = decodeChunks([hexBytes(fixture.samples.voltage14.frameHex)]);
  assert.equal(voltage.out.length, 1);
  assert.deepEqual(voltage.out[0].samples, fixture.samples.voltage14.raw);

  const dirty = decodeChunks([hexBytes(fixture.samples.dirtySlot.frameHex), currentFrame([100000])]);
  assert.equal(dirty.out.length, 1);
  assert.equal(dirty.stats.rejects['bad-tail'], 1);
  assert.equal(dirty.out[0].samples[0], 100000);

  const legalZero = decodeChunks([hexBytes(fixture.samples.legalZeroVolt.frameHex)]);
  assert.deepEqual(legalZero.out[0].samples, [0]);
  const glitch = decodeChunks([hexBytes(fixture.samples.zeroVoltageGlitch.frameHex)]);
  assert.equal(glitch.stats.rejects['zero-voltage-glitch'], 1);
  assert.deepEqual(glitch.out, []);
});
