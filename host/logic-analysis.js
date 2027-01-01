/**
 * Integrity accounting, time-axis projection, edge extraction and pulse/period
 * measurements for the optional logic analyzer module.
 *
 * Precision rules:
 * - sample indices are exact integer units;
 * - seconds are emitted only for TIM4 (clk_src=1, clk_actual_hz>0) or an
 *   explicitly calibrated external rate;
 * - self-clock / unknown-clock sources return samples only (no fabricated ns);
 * - capture_cycles is a 32-bit DWT delta at 160 MHz with software overhead and
 *   a ~26.84 s wrap; it is never used as an exact edge timestamp.
 */

import {
  LA_CLK_EXTERNAL,
  LA_CLK_NAMES,
  LA_CLK_SW_TOGGLE,
  LA_CLK_TIM4_PWM,
  LA_STAT_FLAGS,
  LA_STATE_NAMES,
  LA_WIDTH_16,
  LA_WIDTH_8,
  LOGIC_CORE_HZ,
  LOGIC_DWT_WRAP_CYCLES,
  LOGIC_DWT_WRAP_SECONDS,
  LOGIC_ERROR_CODES,
  LOGIC_LIMITS,
  decodeEdgeCursor,
  encodeEdgeCursor,
} from './logic-contract.js';

/* ───────────────────────────── rate / time ───────────────────────────── */

export function getRateInfo(statusOrConfig = {}, { calibratedExternalHz = null } = {}) {
  const clkSrc = statusOrConfig?.clk_src ?? statusOrConfig?.clkSrc ?? null;
  const clkActualHz = statusOrConfig?.clk_actual_hz ?? 0;
  if (clkSrc === LA_CLK_TIM4_PWM && Number.isInteger(clkActualHz) && clkActualHz > 0) {
    return {
      source: 'tim4',
      mechanism: 'tim4-pwm',
      hz: clkActualHz,
      known: true,
      calibrated: false,
      precise: true,
      clk_actual_hz: clkActualHz,
    };
  }
  if (clkSrc === LA_CLK_EXTERNAL) {
    if (Number.isFinite(calibratedExternalHz) && calibratedExternalHz > 0) {
      return {
        source: 'external',
        mechanism: 'external-pdck',
        hz: calibratedExternalHz,
        known: true,
        calibrated: true,
        precise: true,
        clk_actual_hz: 0,
      };
    }
    return {
      source: 'external',
      mechanism: 'external-pdck',
      hz: null,
      known: false,
      calibrated: false,
      precise: false,
      clk_actual_hz: 0,
      note: 'external clock rate is unknown unless explicitly calibrated',
    };
  }
  if (clkSrc === LA_CLK_SW_TOGGLE || clkSrc === 3) {
    return {
      source: 'self-clock',
      mechanism: clkSrc === LA_CLK_SW_TOGGLE ? 'sw-toggle' : 'gpdma-bsrr',
      hz: null,
      known: false,
      calibrated: false,
      precise: false,
      clk_actual_hz: 0,
      note: 'self-clock frequency is non-uniform and clk_actual_hz is 0; seconds are not derivable',
    };
  }
  return {
    source: 'unknown',
    mechanism: 'unknown',
    hz: null,
    known: false,
    calibrated: false,
    precise: false,
    clk_actual_hz: 0,
    note: 'clock source is unknown',
  };
}

/** Convert an integer sample delta to seconds only when the rate source is known. */
export function sampleTime(deltaSamples, rate) {
  const samples = Number.isFinite(deltaSamples) ? deltaSamples : null;
  if (rate?.known === true && Number.isFinite(rate.hz) && rate.hz > 0 && samples !== null) {
    const seconds = samples / rate.hz;
    return {
      samples,
      unit: 'sample',
      precision: 'sample',
      resolutionSamples: 1,
      uncertaintySamples: 1,
      source: rate.source,
      hz: rate.hz,
      calibrated: rate.calibrated === true,
      precise: true,
      seconds,
      secondsRational: { numerator: samples, denominator: rate.hz },
    };
  }
  return {
    samples,
    unit: 'sample',
    precision: 'sample',
    resolutionSamples: 1,
    uncertaintySamples: 1,
    source: rate?.source ?? 'unknown',
    hz: null,
    calibrated: false,
    precise: false,
    seconds: null,
    note: 'sample index is exact; seconds are unavailable without a known/calibrated rate',
  };
}

/**
 * DWT CYCCNT wrap-risk analysis. capture_cycles is a 32-bit 160 MHz delta
 * (~26.84 s); it also includes software overhead and is not a sample-exact clock.
 */
export function analyzeCaptureCycles({
  captureCycles = 0,
  samplesCaptured = 0,
  rate = null,
  hostDurationMs = null,
} = {}) {
  const wrapSeconds = LOGIC_DWT_WRAP_SECONDS;
  const cycles = Number.isFinite(captureCycles) ? captureCycles : 0;
  const expectedDurationSeconds = rate?.known === true && rate.hz > 0 && samplesCaptured > 0
    ? samplesCaptured / rate.hz
    : (Number.isFinite(hostDurationMs) ? hostDurationMs / 1000 : null);
  const possibleWrap = (Number.isFinite(hostDurationMs) && hostDurationMs > wrapSeconds * 1000)
    || (expectedDurationSeconds !== null && expectedDurationSeconds > wrapSeconds);
  const cyclesPerSample = samplesCaptured > 0 ? cycles / samplesCaptured : null;
  return {
    captureCycles: cycles,
    assumedCoreHz: LOGIC_CORE_HZ,
    wrapCycles: LOGIC_DWT_WRAP_CYCLES,
    wrapSeconds,
    cyclesSeconds: cycles / LOGIC_CORE_HZ,
    cyclesPerSample,
    includesSoftwareOverhead: true,
    possibleWrap,
    wrapped: possibleWrap,
    approximate: true,
    expectedDurationSeconds,
    note: possibleWrap
      ? 'capture_cycles may have wrapped a 32-bit DWT counter (or host duration exceeded 26.84s)'
      : 'capture_cycles is an average 160 MHz DWT delta including software overhead, not an exact first-to-last sample interval',
  };
}

export function buildTimeAxis(status = {}, options = {}) {
  const rate = getRateInfo(status, options);
  const samples = Number.isInteger(status?.samples_captured) ? status.samples_captured : 0;
  const duration = sampleTime(samples, rate);
  const cycles = analyzeCaptureCycles({
    captureCycles: status?.capture_cycles ?? 0,
    samplesCaptured: samples,
    rate,
    hostDurationMs: options.hostDurationMs ?? null,
  });
  const approximation = rate.known
    ? null
    : {
      approximately: true,
      source: 'capture-cycles-assumption',
      assumedCoreHz: LOGIC_CORE_HZ,
      cyclesPerSample: cycles.cyclesPerSample,
      secondsFromCycles: cycles.cyclesSeconds,
      includesSoftwareOverhead: true,
      possibleWrap: cycles.possibleWrap,
      note: 'approxSecondsFromCycles assumes 160 MHz and includes software overhead; not a calibrated timebase',
    };
  return {
    unit: 'sample',
    precision: 'sample',
    uncertaintySamples: 1,
    resolutionSamples: 1,
    sampleCount: samples,
    sampleIndexBase: 0,
    rate,
    duration,
    captureCycles: cycles,
    ...(approximation === null ? {} : { approximate: approximation }),
    absoluteTimeAvailable: false,
    note: 'no absolute timestamps exist; SKY1 timestamp_us and SKYL frames carry no time base',
  };
}

/* ───────────────────────────── integrity ───────────────────────────── */

function normalizeHostCounters(host = {}) {
  const badMagic = Number(host.badMagic ?? 0) || 0;
  const badLength = Number(host.badLength ?? 0) || 0;
  const badHeaderCrc = Number(host.badHeaderCrc ?? 0) || 0;
  const shortFrames = Number(host.shortFrames ?? 0) || 0;
  const badFrames = Number.isFinite(host.badFrames)
    ? host.badFrames
    : badMagic + badLength + badHeaderCrc + shortFrames;
  return {
    seqGaps: Number(host.seqGaps ?? 0) || 0,
    badMagic,
    badLength,
    badHeaderCrc,
    shortFrames,
    badFrames,
    badMagicBytes: Number(host.badMagicBytes ?? 0) || 0,
    truncatedBytes: Number(host.truncatedBytes ?? 0) || 0,
    hostRingOverwritten: Number(host.hostRingOverwritten ?? host.overwrittenBytes ?? 0) || 0,
    receivedBytes: Number.isFinite(host.receivedBytes) ? host.receivedBytes : null,
    expectedBytes: Number.isFinite(host.expectedBytes) ? host.expectedBytes : null,
    gapFrames: Number(host.gapFrames ?? 0) || 0,
    seqDuplicate: Number(host.seqDuplicate ?? 0) || 0,
    seqOutOfOrder: Number(host.seqOutOfOrder ?? 0) || 0,
    seqForwardJump: Number(host.seqForwardJump ?? 0) || 0,
    seqWrapAmbiguous: Number(host.seqWrapAmbiguous ?? 0) || 0,
    seqAmbiguousEvents: Number(host.seqAmbiguousEvents ?? 0) || 0,
  };
}

/**
 * Build the conservative integrity verdict. state/flags/COMPLETE alone never
 * make a capture complete: every firmware error counter and every host-side
 * loss counter must be zero and the state must match the capture mode.
 */
export function buildIntegrity({
  mode = 'burst',
  status = null,
  host = {},
  config = null,
  expectedState = null,
  expectedBytes = null,
  receivedBytes = null,
  extraReasons = [],
} = {}) {
  const counts = normalizeHostCounters(host);
  const reasons = [];
  const expected = expectedState ?? (mode === 'stream' ? 4 : 2);
  if (status === null || typeof status !== 'object') {
    reasons.push('no-status');
  }
  const s = status ?? {};
  const flags = Number(s.flags ?? 0) || 0;
  if (status !== null) {
    if (s.state !== expected) reasons.push('state-mismatch');
    if ((flags & LA_STAT_FLAGS.TIMEOUT) !== 0) reasons.push('flags-timeout');
    if ((flags & LA_STAT_FLAGS.OVR) !== 0) reasons.push('flags-ovr');
    if ((flags & LA_STAT_FLAGS.DMA_ERR) !== 0) reasons.push('flags-dma-err');
    if ((s.pssi_ovr_count ?? 0) > 0) reasons.push('pssi-ovr');
    if ((s.dma_error_count ?? 0) > 0) reasons.push('dma-error');
    if ((s.stream_dropped_bytes ?? 0) > 0) reasons.push('stream-dropped');
    const statusWidth = s.width ?? config?.width ?? null;
    if ((statusWidth === LA_WIDTH_8 || statusWidth === LA_WIDTH_16)
      && Number.isInteger(s.samples_captured) && Number.isInteger(s.bytes_captured)) {
      const expectedBytesForSamples = s.samples_captured * (statusWidth === LA_WIDTH_16 ? 2 : 1);
      if (s.bytes_captured !== expectedBytesForSamples) reasons.push('samples-bytes-mismatch');
    }
    const configWidth = Number.isInteger(config?.width) ? config.width : null;
    if (Number.isInteger(s.width) && configWidth !== null && s.width !== configWidth) reasons.push('width-mismatch');
    const statusClk = Number.isInteger(s.clk_src) ? s.clk_src : null;
    const configClk = Number.isInteger(config?.clkSrc) ? config.clkSrc : (Number.isInteger(config?.clk_src) ? config.clk_src : null);
    if (statusClk !== null && configClk !== null && statusClk !== configClk) reasons.push('clk-src-mismatch');
    if (Number.isInteger(s.stream_chunks) && Number.isInteger(s.stream_bytes_sent)) {
      if (s.stream_bytes_sent > 0) {
        if (s.stream_chunks === 0) {
          reasons.push('stream-chunks-missing');
        } else {
          const minimumChunks = Math.ceil(s.stream_bytes_sent / 500);
          if (s.stream_chunks < minimumChunks || s.stream_chunks > s.stream_bytes_sent) reasons.push('stream-chunks-mismatch');
        }
      } else if (s.stream_chunks > 0) {
        reasons.push('stream-chunks-mismatch');
      }
    }
  }
  if (counts.seqGaps > 0) reasons.push('seq-gap');
  if (counts.badFrames > 0) {
    reasons.push('bad-frame');
    if (counts.badMagic > 0) reasons.push('bad-magic');
    if (counts.badLength > 0) reasons.push('bad-length');
    if (counts.badHeaderCrc > 0) reasons.push('bad-header-crc');
    if (counts.shortFrames > 0) reasons.push('short-frame');
  }
  if (counts.hostRingOverwritten > 0) reasons.push('host-ring-overwritten');

  let truncatedBytes = counts.truncatedBytes;
  let expectedValue = counts.expectedBytes ?? (Number.isFinite(expectedBytes) ? expectedBytes : null);
  let receivedValue = counts.receivedBytes ?? (Number.isFinite(receivedBytes) ? receivedBytes : null);
  if (expectedValue !== null && receivedValue !== null) {
    if (receivedValue < expectedValue) {
      truncatedBytes += expectedValue - receivedValue;
      if (!reasons.includes('truncated')) reasons.push('truncated');
    } else if (receivedValue > expectedValue) {
      reasons.push('byte-count-mismatch');
    }
  }
  if (truncatedBytes > 0 && !reasons.includes('truncated')) reasons.push('truncated');
  for (const reason of Array.isArray(extraReasons) ? extraReasons : []) {
    if (typeof reason === 'string' && reason !== '' && !reasons.includes(reason)) reasons.push(reason);
  }

  const width = Number.isInteger(s.width) ? s.width : (config?.width ?? null);
  const clkActualHz = Number(s.clk_actual_hz ?? 0);
  const rate = getRateInfo({ clk_src: s.clk_src ?? config?.clkSrc ?? null, clk_actual_hz: clkActualHz });
  const cycles = analyzeCaptureCycles({
    captureCycles: s.capture_cycles ?? 0,
    samplesCaptured: s.samples_captured ?? 0,
    rate,
  });
  const ok = reasons.length === 0;
  const snapshot = {
    ok,
    complete: ok,
    reasons,
    mode,
    captureState: s.state === undefined ? 'unknown' : (LA_STATE_NAMES[s.state] ?? 'unknown'),
    expectedState: expected,
    actualState: s.state ?? null,
    expectedStateName: LA_STATE_NAMES[expected] ?? String(expected),
    actualStateName: s.state === undefined ? null : (LA_STATE_NAMES[s.state] ?? `unknown_${s.state}`),
    state: s.state ?? null,
    width,
    clk_src: s.clk_src ?? config?.clkSrc ?? null,
    clk_src_name: LA_CLK_NAMES[s.clk_src ?? config?.clkSrc] ?? null,
    sample_count_req: s.sample_count_req ?? config?.sampleCount ?? null,
    samples_captured: s.samples_captured ?? 0,
    bytes_captured: s.bytes_captured ?? 0,
    capture_cycles: s.capture_cycles ?? 0,
    pssi_ovr_count: s.pssi_ovr_count ?? 0,
    dma_error_count: s.dma_error_count ?? 0,
    stream_bytes_sent: s.stream_bytes_sent ?? 0,
    stream_chunks: s.stream_chunks ?? 0,
    stream_dropped_bytes: s.stream_dropped_bytes ?? 0,
    dma_ht_count: s.dma_ht_count ?? 0,
    dma_tc_count: s.dma_tc_count ?? 0,
    flags,
    statusFlags: flags,
    pattern_mask: s.pattern_mask ?? config?.patternMask ?? 0,
    clk_actual_hz: clkActualHz,
    read_bytes_sent: s.read_bytes_sent ?? 0,
    reserved0: s.reserved0 ?? 0,
    reserved1: s.reserved1 ?? 0,
    seqGaps: counts.seqGaps,
    gapFrames: counts.gapFrames,
    sequence: {
      classificationCounts: {
        duplicate: counts.seqDuplicate,
        'out-of-order': counts.seqOutOfOrder,
        'forward-jump': counts.seqForwardJump,
        'wrap-ambiguous': counts.seqWrapAmbiguous,
      },
      ambiguousCount: counts.seqAmbiguousEvents,
      note: 'gapFrames counts only definite missing frames from forward-jump seq gaps; duplicate/out-of-order/wrap-ambiguous gaps contribute 0 (their legacy u16 forward delta remains only on seq-gap events as legacyGapFrames)',
    },
    badMagic: counts.badMagic,
    badLength: counts.badLength,
    badHeaderCrc: counts.badHeaderCrc,
    shortFrames: counts.shortFrames,
    badFrames: counts.badFrames,
    truncatedBytes,
    hostRingOverwritten: counts.hostRingOverwritten,
    receivedBytes: receivedValue,
    expectedBytes: expectedValue,
    host: { ...counts, truncatedBytes },
    captureCyclesWrapRisk: cycles.possibleWrap,
    captureCycles: cycles,
    rawStatus: status === null ? null : { ...s },
  };
  return snapshot;
}

/* ───────────────────────────── samples / edges ───────────────────────────── */

export function unpackSamples(bytes, width) {
  const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes ?? []);
  if (width === LA_WIDTH_8) {
    return { samples: Array.from(data), sampleCount: data.length, truncatedBytes: 0 };
  }
  if (width === LA_WIDTH_16) {
    const count = Math.floor(data.length / 2);
    const samples = new Array(count);
    for (let index = 0; index < count; index += 1) {
      samples[index] = data[index * 2] | (data[index * 2 + 1] << 8);
    }
    return { samples, sampleCount: count, truncatedBytes: data.length % 2 };
  }
  return { samples: [], sampleCount: 0, truncatedBytes: data.length };
}

export function parseChannelSelection({ channels, channelMask } = {}, width = 16) {
  const maxChannel = width === LA_WIDTH_8 ? 7 : 15;
  const selected = [];
  if (channels !== undefined) {
    if (!Array.isArray(channels) || channels.length === 0 || channels.length > LOGIC_LIMITS.maxChannels) {
      return { ok: false, reason: 'invalid-channels', message: 'channels must be a non-empty array of up to 16 channel numbers' };
    }
    for (const channel of channels) {
      if (!Number.isInteger(channel) || channel < 0 || channel > maxChannel) {
        return { ok: false, reason: 'invalid-channel', message: `channel ${String(channel)} is outside 0..${maxChannel}` };
      }
      if (!selected.includes(channel)) selected.push(channel);
    }
  }
  if (channelMask !== undefined) {
    const limit = width === LA_WIDTH_8 ? 0xff : 0xffff;
    if (!Number.isInteger(channelMask) || channelMask < 0 || channelMask > limit) {
      return { ok: false, reason: 'invalid-channel-mask', message: `channelMask must fit width ${width}` };
    }
    for (let channel = 0; channel <= maxChannel; channel += 1) {
      if ((channelMask & (1 << channel)) !== 0 && !selected.includes(channel)) selected.push(channel);
    }
  }
  if (channels === undefined && channelMask === undefined) {
    for (let channel = 0; channel <= maxChannel; channel += 1) selected.push(channel);
  }
  selected.sort((a, b) => a - b);
  return { ok: true, channels: selected };
}

function edgeTime(edge, rate) {
  const time = sampleTime(edge.sampleIndex, rate);
  return { ...edge, time };
}

function analysisFailure(code, message, details) {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(details === undefined || details === null ? {} : { details }),
    },
    executed: false,
    outcome: 'not-executed',
  };
}

export function extractEdges({
  bytes,
  width = 8,
  channels = undefined,
  channelMask = undefined,
  edge = 'both',
  offsetSamples = undefined,
  sampleCount = undefined,
  cursor = undefined,
  limit = LOGIC_LIMITS.maxEdgesPage,
  rate = null,
  captureId = null,
  generation = null,
  complete = null,
  integrity = null,
  sampleBaseOffset = 0,
  breaks = undefined,
  breakOffsets = undefined,
  gapOffsets = undefined,
  gaps = undefined,
  discontinuities = undefined,
  breakUnit = 'byte',
  breaksUnit = undefined,
} = {}) {
  const selection = parseChannelSelection({ channels, channelMask }, width);
  if (selection.ok !== true) {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, selection.message, { reason: selection.reason });
  }
  if (edge !== 'both' && edge !== 'rising' && edge !== 'falling') {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'edge must be rising, falling or both', { reason: 'invalid-edge' });
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > LOGIC_LIMITS.maxEdgesPage) {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `limit must be an integer 1..${LOGIC_LIMITS.maxEdgesPage}`, { reason: 'invalid-limit' });
  }
  if (!Number.isInteger(sampleBaseOffset) || sampleBaseOffset < 0) {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'sampleBaseOffset must be a non-negative integer', { reason: 'invalid-sample-base' });
  }
  const base = sampleBaseOffset;
  const currentCaptureId = typeof captureId === 'string' && captureId !== '' ? captureId : null;
  const currentGeneration = Number.isInteger(generation) && generation >= 0 ? generation : null;
  const unpacked = unpackSamples(bytes, width);
  const totalRelative = unpacked.sampleCount;
  const totalSamples = base + totalRelative;
  let startRelative = 0;
  let channelStart = 0;
  if (cursor !== undefined && cursor !== null) {
    const parsedCursor = decodeEdgeCursor(cursor);
    if (parsedCursor === null || parsedCursor.channelOffset >= selection.channels.length) {
      return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'cursor is not a valid logic edge cursor', { reason: 'invalid-cursor' });
    }
    if (parsedCursor.captureId !== currentCaptureId || parsedCursor.generation !== currentGeneration) {
      return analysisFailure(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'edge cursor belongs to an older or different capture generation', {
        reason: parsedCursor.captureId !== currentCaptureId ? 'capture-changed' : 'generation-changed',
        captureId: currentCaptureId,
        generation: currentGeneration,
        cursorCaptureId: parsedCursor.captureId,
        cursorGeneration: parsedCursor.generation,
        oldestSampleOffset: base,
        newestSampleOffset: totalSamples,
      });
    }
    const sameChannels = parsedCursor.channels.length === selection.channels.length
      && parsedCursor.channels.every((channel, index) => channel === selection.channels[index]);
    if (!sameChannels) {
      return analysisFailure(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'edge cursor was issued for a different channel selection', {
        reason: 'cursor-channels-mismatch',
        cursorChannels: parsedCursor.channels,
        currentChannels: selection.channels,
        oldestSampleOffset: base,
        newestSampleOffset: totalSamples,
      });
    }
    if (offsetSamples !== undefined && offsetSamples !== 0 && offsetSamples !== parsedCursor.sampleIndex) {
      return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'cursor and offsetSamples disagree', { reason: 'cursor-offset-conflict' });
    }
    startRelative = parsedCursor.sampleIndex - base;
    channelStart = parsedCursor.channelOffset;
    if (startRelative < 0) {
      return analysisFailure(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'cursor precedes the oldest buffered sample', {
        reason: 'cursor-too-old',
        oldestSampleOffset: base,
        newestSampleOffset: totalSamples,
      });
    }
    if (startRelative > totalRelative || (totalRelative > 0 && startRelative === totalRelative)) {
      return analysisFailure(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'cursor sample index is ahead of the newest sample', {
        reason: 'cursor-ahead',
        cursorSampleIndex: parsedCursor.sampleIndex,
        oldestSampleOffset: base,
        newestSampleOffset: totalSamples,
      });
    }
  } else {
    const requested = offsetSamples === undefined ? base : offsetSamples;
    if (!Number.isInteger(requested) || requested < 0) {
      return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'offsetSamples must be a non-negative integer', { reason: 'invalid-offset' });
    }
    if (requested < base) {
      return analysisFailure(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'offsetSamples precedes the oldest buffered sample', {
        reason: 'offset-too-old',
        oldestSampleOffset: base,
        newestSampleOffset: totalSamples,
      });
    }
    startRelative = Math.min(totalRelative, requested - base);
  }
  let endRelative = totalRelative;
  if (sampleCount !== undefined) {
    if (!Number.isInteger(sampleCount) || sampleCount < 0) {
      return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'sampleCount must be a non-negative integer', { reason: 'invalid-sample-count' });
    }
    endRelative = Math.min(totalRelative, startRelative + sampleCount);
  }
  const defaultUnit = (breaksUnit ?? breakUnit) === 'sample' ? 'sample' : 'byte';
  const rawBreaks = breaks ?? breakOffsets ?? gapOffsets ?? gaps ?? discontinuities ?? [];
  const normalizedBreaks = normalizeBreakOffsets(rawBreaks, {
    width,
    sampleBaseOffset: base,
    unit: defaultUnit,
  });
  // Full-buffer segmentation distinguishes a true break boundary from a plain
  // offsetSamples/cursor start inside a continuous segment.
  const fullLayout = buildWindowSegmentation({ start: 0, end: totalRelative, base, breaks: normalizedBreaks });
  const windowLayout = buildWindowSegmentation({ start: startRelative, end: endRelative, base, breaks: normalizedBreaks });
  const breakReasons = [];
  for (const entry of windowLayout.breaksInWindow) {
    for (const reason of entry.reasons) {
      if (!breakReasons.includes(reason)) breakReasons.push(reason);
    }
  }
  const integrityReasons = Array.isArray(integrity?.reasons)
    ? integrity.reasons.filter((reason) => typeof reason === 'string' && reason !== '')
    : [];
  const completenessReasons = [];
  for (const reason of [...breakReasons, ...integrityReasons]) {
    if (!completenessReasons.includes(reason)) completenessReasons.push(reason);
  }
  if (unpacked.truncatedBytes > 0 && !completenessReasons.includes('truncated')) completenessReasons.push('truncated');
  if (complete === false && completenessReasons.length === 0) completenessReasons.push('capture-incomplete');
  const windowHasLoss = windowLayout.breaksInWindow.length > 0 || unpacked.truncatedBytes > 0 || complete === false;
  const resultComplete = windowHasLoss ? false : complete;

  const scanSegments = [];
  for (const segment of fullLayout.segments) {
    const clippedStart = Math.max(startRelative, segment.start);
    const clippedEnd = Math.min(endRelative, segment.end);
    if (clippedEnd > clippedStart) {
      scanSegments.push({ start: clippedStart, end: clippedEnd, segmentStart: segment.start });
    }
  }
  const selectionCount = selection.channels.length;
  const edges = [];
  let hasMore = false;
  let nextCursor = null;
  let scannedSamples = 0;
  for (let segmentIndex = 0; segmentIndex < scanSegments.length && !hasMore; segmentIndex += 1) {
    const segment = scanSegments[segmentIndex];
    const previous = new Map();
    const isFirst = segmentIndex === 0;
    // Resume inside a continuous segment (cursor/offset mid-segment) keeps the
    // previous level from sample-1; a segment that begins at a break resets the
    // comparison level to its first sample so no cross-break edge is emitted.
    const continuesFromBefore = isFirst && startRelative > segment.segmentStart;
    let scanStart;
    if (continuesFromBefore) {
      const before = unpacked.samples[startRelative - 1] ?? 0;
      for (const channel of selection.channels) previous.set(channel, (before >>> channel) & 1);
      if (channelStart > 0) {
        // Channels before channelStart were already emitted from this sample on
        // the previous page; advance their previous level to this sample.
        const resumeValue = unpacked.samples[startRelative] ?? 0;
        for (let channelIndex = 0; channelIndex < channelStart; channelIndex += 1) {
          const channel = selection.channels[channelIndex];
          previous.set(channel, (resumeValue >>> channel) & 1);
        }
      }
      scanStart = startRelative;
    } else {
      const first = unpacked.samples[segment.start] ?? 0;
      for (const channel of selection.channels) previous.set(channel, (first >>> channel) & 1);
      scannedSamples += 1;
      scanStart = segment.start + 1;
    }
    for (let relative = scanStart; relative < segment.end && !hasMore; relative += 1) {
      const value = unpacked.samples[relative];
      const firstChannelIndex = continuesFromBefore && relative === startRelative ? channelStart : 0;
      for (let channelIndex = firstChannelIndex; channelIndex < selectionCount; channelIndex += 1) {
        const channel = selection.channels[channelIndex];
        const level = (value >>> channel) & 1;
        const was = previous.get(channel);
        if (level !== was) {
          const direction = level === 1 ? 'rising' : 'falling';
          if (edge === 'both' || edge === direction) {
            if (edges.length >= limit) {
              hasMore = true;
              nextCursor = encodeEdgeCursor(base + relative, channelIndex, {
                captureId: currentCaptureId,
                generation: currentGeneration,
                channels: selection.channels,
              });
              break;
            }
            edges.push(edgeTime({
              index: edges.length,
              channel,
              direction,
              sampleIndex: base + relative,
              previousSampleIndex: base + relative - 1,
              previousLevel: was,
              level,
              deltaSamples: 1,
            }, rate));
          }
        }
        previous.set(channel, level);
      }
      if (!hasMore) scannedSamples += 1;
    }
  }
  const breaksValue = normalizedBreaks.map((entry) => ({
    ...(entry.offsetBytes === undefined ? {} : { offsetBytes: entry.offsetBytes }),
    ...(entry.offsetSamples === undefined ? {} : { offsetSamples: entry.offsetSamples }),
    startSample: entry.gapStart,
    endSample: entry.gapEnd,
    atSample: entry.atSample,
    aligned: entry.aligned !== false,
    ...(entry.overflow === true ? { overflow: true } : {}),
    ...(entry.taintToEnd === true ? { taintToEnd: true } : {}),
    ...(Number.isInteger(entry.droppedBreaks) ? { droppedBreaks: entry.droppedBreaks } : {}),
    reason: entry.reasons[0],
    reasons: [...entry.reasons],
  }));
  return {
    ok: true,
    value: {
      captureId,
      generation,
      width,
      channels: selection.channels,
      edge,
      edges,
      edgeCount: edges.length,
      hasMore,
      nextCursor,
      scannedSamples,
      sampleBaseOffset: base,
      oldestSampleOffset: base,
      newestSampleOffset: totalSamples,
      sampleStart: base + startRelative,
      sampleEnd: base + endRelative,
      totalSamples,
      truncated: unpacked.truncatedBytes > 0,
      truncatedBytes: unpacked.truncatedBytes,
      gapRanges: windowLayout.gapRanges,
      gaps: windowLayout.gapRanges,
      breaks: breaksValue,
      complete: resultComplete,
      completeness: {
        complete: resultComplete,
        reasons: completenessReasons,
        breakReasons,
        integrityReasons,
        gapCount: windowLayout.gapRanges.length,
        breakCount: windowLayout.breaksInWindow.length,
      },
      incompleteReasons: completenessReasons,
      completenessReasons,
      reasons: completenessReasons,
      rate,
      precision: 'sample',
      uncertaintySamples: 1,
      integrity,
    },
  };
}

function statOfValues(values) {
  if (values.length === 0) {
    return {
      count: 0,
      min: null,
      max: null,
      avg: null,
      first: null,
      last: null,
      sum: 0,
    };
  }
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
    sum += value;
  }
  return {
    count: values.length,
    min,
    max,
    avg: sum / values.length,
    first: values[0],
    last: values[values.length - 1],
    sum,
  };
}

function durationStat(values, rate, { complete = true, reasons = [] } = {}) {
  const stat = statOfValues(values);
  const reasonList = Array.isArray(reasons) ? [...reasons] : [];
  const meta = {
    complete: complete !== false,
    incomplete: complete === false,
    reasons: reasonList,
  };
  if (stat.count === 0) {
    return {
      count: 0,
      minSamples: null,
      maxSamples: null,
      avgSamples: null,
      firstSamples: null,
      lastSamples: null,
      min: null,
      max: null,
      avg: null,
      first: null,
      last: null,
      unit: 'sample',
      precision: 'sample',
      uncertaintySamples: 1,
      source: rate?.source ?? 'unknown',
      seconds: null,
      ...meta,
    };
  }
  const known = rate?.known === true && rate.hz > 0;
  const convert = (value) => (known ? value / rate.hz : null);
  return {
    count: stat.count,
    minSamples: stat.min,
    maxSamples: stat.max,
    avgSamples: stat.avg,
    firstSamples: stat.first,
    lastSamples: stat.last,
    // seconds are populated only for TIM4 / calibrated external rate
    min: convert(stat.min),
    max: convert(stat.max),
    avg: convert(stat.avg),
    first: convert(stat.first),
    last: convert(stat.last),
    minSeconds: convert(stat.min),
    maxSeconds: convert(stat.max),
    avgSeconds: convert(stat.avg),
    firstSeconds: convert(stat.first),
    lastSeconds: convert(stat.last),
    unit: 'sample',
    secondsUnit: known ? 'second' : null,
    precision: 'sample',
    uncertaintySamples: 1,
    source: rate?.source ?? 'unknown',
    hz: rate?.known === true ? rate.hz : null,
    seconds: known ? {
      min: convert(stat.min),
      max: convert(stat.max),
      avg: convert(stat.avg),
      first: convert(stat.first),
      last: convert(stat.last),
    } : null,
    ...meta,
  };
}

/* ─────────────────────── capture break normalization ─────────────────────── */

function normalizeBreakReasonList(input) {
  const list = Array.isArray(input) ? input : [input];
  const reasons = [];
  for (const item of list) {
    if (typeof item !== 'string' || item.trim() === '') continue;
    const reason = item.trim();
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  return reasons;
}

function sampleBreakFromByteOffset(offsetBytes, width, reasons, extra = {}) {
  if (width === LA_WIDTH_16) {
    if (offsetBytes % 2 === 0) {
      const sample = offsetBytes / 2;
      return {
        gapStart: sample,
        gapEnd: sample,
        atSample: sample,
        offsetBytes,
        offsetSamples: sample,
        aligned: true,
        reasons,
        ...extra,
      };
    }
    // A break inside a 16-bit sample corrupts that sample; exclude it rather
    // than splicing its low byte from one segment with its high byte from another.
    const sample = Math.floor(offsetBytes / 2);
    return {
      gapStart: sample,
      gapEnd: sample + 1,
      atSample: sample + 1,
      offsetBytes,
      offsetSamples: sample,
      aligned: false,
      reasons,
      ...extra,
    };
  }
  return {
    gapStart: offsetBytes,
    gapEnd: offsetBytes,
    atSample: offsetBytes,
    offsetBytes,
    offsetSamples: offsetBytes,
    aligned: true,
    reasons,
    ...extra,
  };
}

function sampleBreakFromSampleOffset(offsetSamples, reasons, extra = {}) {
  return {
    gapStart: offsetSamples,
    gapEnd: offsetSamples,
    atSample: offsetSamples,
    offsetSamples,
    aligned: true,
    reasons,
    ...extra,
  };
}

function parseBreakEntry(item, { width, sampleBaseOffset, defaultUnit }) {
  if (typeof item === 'number') {
    if (!Number.isFinite(item) || item < 0) return null;
    const value = Math.trunc(item);
    const reasons = ['discontinuity'];
    return defaultUnit === 'sample'
      ? sampleBreakFromSampleOffset(value, reasons)
      : sampleBreakFromByteOffset(value, width, reasons);
  }
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  const reasons = normalizeBreakReasonList(item.reasons ?? item.reason ?? item.cause ?? item.causes);
  const finalReasons = reasons.length > 0 ? reasons : ['discontinuity'];
  const unit = item.unit ?? item.units ?? null;
  const extra = {};
  if (Number.isInteger(item.offsetBytes) && item.offsetBytes >= 0) extra.rawOffsetBytes = item.offsetBytes;
  if (item.overflow === true || item.taintToEnd === true || finalReasons.includes('break-table-overflow')) {
    extra.overflow = true;
    extra.taintToEnd = item.taintToEnd !== false;
    if (Number.isInteger(item.droppedBreaks) && item.droppedBreaks > 0) extra.droppedBreaks = item.droppedBreaks;
  }
  if (item.aligned === false && Number.isInteger(item.offsetBytes) && item.offsetBytes >= 0) {
    return sampleBreakFromByteOffset(item.offsetBytes, width, finalReasons, extra);
  }
  if (unit === 'sample') {
    if (Number.isInteger(item.offset) && item.offset >= 0) {
      return sampleBreakFromSampleOffset(item.offset, finalReasons, extra);
    }
  }
  for (const field of ['offsetSamples', 'sampleOffset', 'sampleIndex', 'atSample', 'boundarySample']) {
    if (Number.isInteger(item[field]) && item[field] >= 0) {
      return sampleBreakFromSampleOffset(item[field], finalReasons, extra);
    }
  }
  if (Number.isInteger(item.relativeSampleOffset) && item.relativeSampleOffset >= 0) {
    return sampleBreakFromSampleOffset(item.relativeSampleOffset + sampleBaseOffset, finalReasons, extra);
  }
  if (Number.isInteger(item.gapStart) && item.gapStart >= 0) {
    const gapEnd = Number.isInteger(item.gapEnd) && item.gapEnd >= item.gapStart
      ? item.gapEnd
      : item.gapStart;
    const atSample = Number.isInteger(item.atSample) && item.atSample >= 0 ? item.atSample : gapEnd;
    const entry = {
      gapStart: item.gapStart,
      gapEnd,
      atSample,
      aligned: item.aligned !== false,
      reasons: finalReasons,
      ...extra,
    };
    if (Number.isInteger(item.offsetBytes) && item.offsetBytes >= 0) entry.offsetBytes = item.offsetBytes;
    if (Number.isInteger(item.offsetSamples) && item.offsetSamples >= 0) entry.offsetSamples = item.offsetSamples;
    return entry;
  }
  for (const field of ['offsetBytes', 'byteOffset']) {
    if (Number.isInteger(item[field]) && item[field] >= 0) {
      const aligned = item[field] % (width === LA_WIDTH_16 ? 2 : 1) === 0;
      if (item.aligned === false && !aligned) {
        const entry = sampleBreakFromByteOffset(item[field], width, finalReasons, extra);
        if (Number.isInteger(item.offsetSamples) && item.offsetSamples >= 0) entry.offsetSamples = item.offsetSamples;
        return entry;
      }
      return sampleBreakFromByteOffset(item[field], width, finalReasons, extra);
    }
  }
  if (Number.isInteger(item.offset) && item.offset >= 0) {
    return unit === 'sample'
      ? sampleBreakFromSampleOffset(item.offset, finalReasons, extra)
      : sampleBreakFromByteOffset(item.offset, width, finalReasons, extra);
  }
  return null;
}

/**
 * Normalize capture-store break entries (byte offsets or sample offsets) into
 * absolute sample boundary entries. Input broken by a seq gap, bad frame or
 * resync is converted without guessing a missing-sample count.
 */
export function normalizeBreakOffsets(rawBreaks, {
  width = 8,
  sampleBaseOffset = 0,
  unit = 'byte',
} = {}) {
  if (!Array.isArray(rawBreaks)) return [];
  const defaultUnit = unit === 'sample' ? 'sample' : 'byte';
  const merged = new Map();
  for (const item of rawBreaks) {
    const parsed = parseBreakEntry(item, { width, sampleBaseOffset, defaultUnit });
    if (parsed === null) continue;
    const entry = {
      gapStart: parsed.gapStart,
      gapEnd: parsed.gapEnd,
      atSample: parsed.atSample,
      aligned: parsed.aligned !== false,
      reasons: normalizeBreakReasonList(parsed.reasons ?? ['discontinuity']),
    };
    if (entry.reasons.length === 0) entry.reasons.push('discontinuity');
    if (Number.isInteger(parsed.offsetBytes) && parsed.offsetBytes >= 0) entry.offsetBytes = parsed.offsetBytes;
    if (Number.isInteger(parsed.offsetSamples) && parsed.offsetSamples >= 0) entry.offsetSamples = parsed.offsetSamples;
    if (Number.isInteger(parsed.rawOffsetBytes) && parsed.rawOffsetBytes >= 0 && entry.offsetBytes === undefined) {
      entry.offsetBytes = parsed.rawOffsetBytes;
    }
    if (parsed.overflow === true || parsed.taintToEnd === true) {
      entry.overflow = true;
      entry.taintToEnd = parsed.taintToEnd !== false;
      if (Number.isInteger(parsed.droppedBreaks) && parsed.droppedBreaks > 0) entry.droppedBreaks = parsed.droppedBreaks;
    }
    const key = `${entry.gapStart}:${entry.gapEnd}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, entry);
      continue;
    }
    for (const reason of entry.reasons) {
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
    }
    if (existing.offsetBytes === undefined && entry.offsetBytes !== undefined) existing.offsetBytes = entry.offsetBytes;
    if (existing.offsetSamples === undefined && entry.offsetSamples !== undefined) existing.offsetSamples = entry.offsetSamples;
    if (entry.aligned === false) existing.aligned = false;
    if (entry.overflow === true) existing.overflow = true;
    if (entry.taintToEnd === true) existing.taintToEnd = true;
    if (existing.droppedBreaks === undefined && entry.droppedBreaks !== undefined) existing.droppedBreaks = entry.droppedBreaks;
  }
  const normalized = [...merged.values()];
  for (const entry of normalized) {
    entry.reason = entry.reasons[0];
  }
  normalized.sort((a, b) => (a.gapStart - b.gapStart) || (a.gapEnd - b.gapEnd));
  return normalized;
}

function buildWindowSegmentation({ start, end, base, breaks }) {
  const windowStartAbs = base + start;
  const windowEndAbs = base + end;
  const breaksInWindow = [];
  const cuts = new Set();
  const excluded = [];
  for (const entry of breaks) {
    if (entry.taintToEnd === true) {
      // Overflow sentinel: every sample from the earliest dropped break onward
      // is untrusted, so fail closed by excluding the whole suffix from the window.
      const inside = entry.gapStart < windowEndAbs
        || (windowStartAbs === windowEndAbs && entry.gapStart <= windowStartAbs);
      if (!inside) continue;
      breaksInWindow.push(entry);
      const relativeStart = Math.max(start, entry.gapStart - base);
      if (relativeStart < end) {
        excluded.push([relativeStart, end]);
        cuts.add(relativeStart);
      }
      continue;
    }
    const zeroWidth = entry.gapEnd <= entry.gapStart;
    const inside = zeroWidth
      ? (entry.gapStart >= windowStartAbs && entry.gapStart <= windowEndAbs)
      : (entry.gapStart < windowEndAbs && entry.gapEnd > windowStartAbs);
    if (!inside) continue;
    breaksInWindow.push(entry);
    if (zeroWidth) {
      const relative = entry.gapStart - base;
      if (relative > start && relative < end) cuts.add(relative);
      continue;
    }
    const relativeStart = Math.max(start, entry.gapStart - base);
    const relativeEnd = Math.min(end, entry.gapEnd - base);
    if (relativeEnd > relativeStart) {
      excluded.push([relativeStart, relativeEnd]);
      cuts.add(relativeStart);
      cuts.add(relativeEnd);
    }
  }
  const points = [start, end];
  for (const cut of cuts) {
    if (cut > start && cut < end) points.push(cut);
  }
  points.sort((a, b) => a - b);
  const uniquePoints = [];
  for (const point of points) {
    if (uniquePoints[uniquePoints.length - 1] !== point) uniquePoints.push(point);
  }
  excluded.sort((a, b) => a[0] - b[0]);
  const mergedExcluded = [];
  for (const range of excluded) {
    const last = mergedExcluded[mergedExcluded.length - 1];
    if (last !== undefined && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else mergedExcluded.push([range[0], range[1]]);
  }
  const segments = [];
  for (let index = 0; index < uniquePoints.length - 1; index += 1) {
    const segmentStart = uniquePoints[index];
    const segmentEnd = uniquePoints[index + 1];
    if (segmentEnd <= segmentStart) continue;
    let cursor = segmentStart;
    for (const [exStart, exEnd] of mergedExcluded) {
      if (exEnd <= cursor || exStart >= segmentEnd) continue;
      if (exStart > cursor) {
        const chunkEnd = Math.min(exStart, segmentEnd);
        if (chunkEnd > cursor) segments.push({ start: cursor, end: chunkEnd });
      }
      cursor = Math.max(cursor, Math.min(exEnd, segmentEnd));
      if (cursor >= segmentEnd) break;
    }
    if (cursor < segmentEnd) segments.push({ start: cursor, end: segmentEnd });
  }
  const gapRanges = breaksInWindow.map((entry) => {
    const taintToEnd = entry.taintToEnd === true;
    return {
      startSample: entry.gapStart,
      endSample: taintToEnd ? Math.max(entry.gapEnd, base + end) : entry.gapEnd,
      atSample: entry.atSample,
      ...(entry.offsetBytes === undefined ? {} : { offsetBytes: entry.offsetBytes }),
      ...(entry.offsetSamples === undefined ? {} : { offsetSamples: entry.offsetSamples }),
      ...(entry.aligned === false ? { aligned: false } : {}),
      ...(entry.overflow === true ? { overflow: true } : {}),
      ...(taintToEnd ? { taintToEnd: true } : {}),
      ...(Number.isInteger(entry.droppedBreaks) ? { droppedBreaks: entry.droppedBreaks } : {}),
      reason: entry.reasons[0],
      reasons: [...entry.reasons],
    };
  });
  return { segments, gapRanges, breaksInWindow };
}

function measureChannel(samples, channel, start, end, rate, sampleBaseOffset = 0, options = {}) {
  const layoutSegments = Array.isArray(options.segments) ? options.segments : [{ start, end }];
  const effectiveSegments = layoutSegments.filter((segment) => (
    segment.end > segment.start && segment.end > start && segment.start < end
  ));
  const reasonList = Array.isArray(options.reasons) ? [...options.reasons] : [];
  const breakCount = Number.isInteger(options.breakCount) ? options.breakCount : 0;
  const hasBreaks = breakCount > 0;
  let firstLevel = 0;
  let lastLevel = 0;
  let firstSampleCaptured = false;
  let firstEdgeDirection = null;
  let lastEdgeDirection = null;
  let lastEdgeIndex = null;
  let risingCount = 0;
  let fallingCount = 0;
  let edges = 0;
  let samplesScanned = 0;
  let highPulseOpenAtSegmentBoundary = false;
  let lowPulseOpenAtSegmentBoundary = false;
  const highPulses = [];
  const lowPulses = [];
  const periods = [];
  const duties = [];
  for (let segmentIndex = 0; segmentIndex < effectiveSegments.length; segmentIndex += 1) {
    const segment = effectiveSegments[segmentIndex];
    const segStart = Math.max(start, segment.start);
    const segEnd = Math.min(end, segment.end);
    const segFirst = (samples[segStart] >>> channel) & 1;
    if (!firstSampleCaptured) {
      firstLevel = segFirst;
      firstSampleCaptured = true;
    }
    if (segmentIndex > 0) {
      if (segFirst === 1) highPulseOpenAtSegmentBoundary = true;
      else lowPulseOpenAtSegmentBoundary = true;
    }
    samplesScanned += segEnd - segStart;
    let previous = segFirst;
    let lastRising = null;
    let lastFalling = null;
    let currentHighSamples = null;
    for (let index = segStart + 1; index < segEnd; index += 1) {
      const level = (samples[index] >>> channel) & 1;
      if (level !== previous) {
        edges += 1;
        const direction = level === 1 ? 'rising' : 'falling';
        if (firstEdgeDirection === null) firstEdgeDirection = direction;
        if (level === 1) {
          risingCount += 1;
          if (lastFalling !== null) {
            lowPulses.push(index - lastFalling);
          }
          if (lastRising !== null) {
            const period = index - lastRising;
            periods.push(period);
            if (currentHighSamples !== null && currentHighSamples > 0) {
              duties.push(currentHighSamples / period);
            }
          }
          lastRising = index;
          currentHighSamples = null;
        } else {
          fallingCount += 1;
          if (lastRising !== null) {
            const width = index - lastRising;
            highPulses.push(width);
            currentHighSamples = width;
          }
          lastFalling = index;
        }
        lastEdgeIndex = index;
        lastEdgeDirection = direction;
      }
      previous = level;
    }
    lastLevel = previous;
    if (segmentIndex < effectiveSegments.length - 1) {
      if (previous === 1) highPulseOpenAtSegmentBoundary = true;
      else lowPulseOpenAtSegmentBoundary = true;
    }
  }
  if (!firstSampleCaptured) {
    firstLevel = 0;
    lastLevel = 0;
  }
  const truncatedStart = firstLevel === 1 || (edges > 0 && firstEdgeDirection === 'rising');
  const truncatedEnd = lastLevel === 1 || (edges > 0 && lastEdgeDirection === 'falling');
  const truncatedAny = truncatedStart || truncatedEnd || hasBreaks;
  const dutyStat = statOfValues(duties);
  const statsComplete = !hasBreaks && reasonList.length === 0;
  const statMeta = { complete: statsComplete, reasons: reasonList };
  return {
    channel,
    samplesScanned,
    edgeCount: edges,
    risingCount,
    fallingCount,
    lastEdgeSample: lastEdgeIndex === null ? null : sampleBaseOffset + lastEdgeIndex,
    flat: edges === 0,
    complete: statsComplete,
    incompleteReasons: reasonList,
    truncated: { start: truncatedStart, end: truncatedEnd, any: truncatedAny, breaks: hasBreaks },
    pulseWidth: {
      high: durationStat(highPulses, rate, statMeta),
      low: durationStat(lowPulses, rate, statMeta),
    },
    period: durationStat(periods, rate, statMeta),
    dutyCycle: {
      count: dutyStat.count,
      min: dutyStat.min,
      max: dutyStat.max,
      avg: dutyStat.avg,
      first: dutyStat.first,
      last: dutyStat.last,
      unit: 'ratio',
      precision: 'sample',
      complete: statsComplete,
      incomplete: !statsComplete,
      reasons: reasonList,
      note: 'duty cycle is exact at sample resolution; seconds not involved',
    },
    incomplete: {
      highPulseOpenAtStart: firstLevel === 1,
      highPulseOpenAtEnd: lastLevel === 1,
      lowPulseOpenAtStart: edges > 0 && firstEdgeDirection === 'rising',
      lowPulseOpenAtEnd: edges > 0 && lastEdgeDirection === 'falling',
      dueToBreaks: hasBreaks,
      breakCount,
      segmentCount: effectiveSegments.length,
      reasons: reasonList,
      highPulseOpenAtSegmentBoundary,
      lowPulseOpenAtSegmentBoundary,
    },
    note: edges === 0
      ? 'channel is flat in the scanned window (no complete period statistics)'
      : undefined,
  };
}

export function measureChannels({
  bytes,
  width = 8,
  channels = undefined,
  channelMask = undefined,
  offsetSamples = undefined,
  sampleCount = undefined,
  rate = null,
  captureId = null,
  generation = null,
  complete = null,
  integrity = null,
  sampleBaseOffset = 0,
  breaks = undefined,
  breakOffsets = undefined,
  gapOffsets = undefined,
  gaps = undefined,
  discontinuities = undefined,
  breakUnit = 'byte',
  breaksUnit = undefined,
} = {}) {
  const selection = parseChannelSelection({ channels, channelMask }, width);
  if (selection.ok !== true) {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, selection.message, { reason: selection.reason });
  }
  if (!Number.isInteger(sampleBaseOffset) || sampleBaseOffset < 0) {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'sampleBaseOffset must be a non-negative integer', { reason: 'invalid-sample-base' });
  }
  const base = sampleBaseOffset;
  const unpacked = unpackSamples(bytes, width);
  const totalRelative = unpacked.sampleCount;
  const totalSamples = base + totalRelative;
  const requestedStart = offsetSamples === undefined ? base : offsetSamples;
  if (!Number.isInteger(requestedStart) || requestedStart < 0) {
    return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'offsetSamples must be a non-negative integer', { reason: 'invalid-offset' });
  }
  if (requestedStart < base) {
    return analysisFailure(LOGIC_ERROR_CODES.CURSOR_EXPIRED, 'offsetSamples precedes the oldest buffered sample', {
      reason: 'offset-too-old',
      oldestSampleOffset: base,
      newestSampleOffset: totalSamples,
    });
  }
  const start = Math.min(totalRelative, requestedStart - base);
  let end = totalRelative;
  if (sampleCount !== undefined) {
    if (!Number.isInteger(sampleCount) || sampleCount < 0) {
      return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, 'sampleCount must be a non-negative integer', { reason: 'invalid-sample-count' });
    }
    if (sampleCount > LOGIC_LIMITS.maxMeasureSamples) {
      return analysisFailure(LOGIC_ERROR_CODES.INVALID_ARGUMENT, `sampleCount must be <= ${LOGIC_LIMITS.maxMeasureSamples}`, { reason: 'sample-count-limit' });
    }
    end = Math.min(totalRelative, start + sampleCount);
  }
  const limitWindow = Math.min(end, start + LOGIC_LIMITS.maxMeasureSamples);
  const defaultUnit = (breaksUnit ?? breakUnit) === 'sample' ? 'sample' : 'byte';
  const rawBreaks = breaks ?? breakOffsets ?? gapOffsets ?? gaps ?? discontinuities ?? [];
  const normalizedBreaks = normalizeBreakOffsets(rawBreaks, {
    width,
    sampleBaseOffset: base,
    unit: defaultUnit,
  });
  const layout = buildWindowSegmentation({ start, end: limitWindow, base, breaks: normalizedBreaks });
  const breakReasons = [];
  for (const entry of layout.breaksInWindow) {
    for (const reason of entry.reasons) {
      if (!breakReasons.includes(reason)) breakReasons.push(reason);
    }
  }
  const integrityReasons = Array.isArray(integrity?.reasons)
    ? integrity.reasons.filter((reason) => typeof reason === 'string' && reason !== '')
    : [];
  const completenessReasons = [];
  for (const reason of [...breakReasons, ...integrityReasons]) {
    if (!completenessReasons.includes(reason)) completenessReasons.push(reason);
  }
  if (unpacked.truncatedBytes > 0 && !completenessReasons.includes('truncated')) completenessReasons.push('truncated');
  if (complete === false && completenessReasons.length === 0) completenessReasons.push('capture-incomplete');
  const windowHasLoss = layout.breaksInWindow.length > 0 || unpacked.truncatedBytes > 0 || complete === false;
  const resultComplete = windowHasLoss ? false : complete;
  const perChannel = selection.channels.map((channel) => measureChannel(
    unpacked.samples,
    channel,
    start,
    limitWindow,
    rate,
    base,
    {
      segments: layout.segments,
      reasons: completenessReasons,
      breakCount: layout.breaksInWindow.length,
    },
  ));
  const segments = layout.segments.map((segment) => ({
    startSample: base + segment.start,
    endSample: base + segment.end,
    sampleCount: segment.end - segment.start,
  }));
  const samplesScanned = layout.segments.reduce((sum, segment) => sum + (segment.end - segment.start), 0);
  const breaksValue = normalizedBreaks.map((entry) => ({
    ...(entry.offsetBytes === undefined ? {} : { offsetBytes: entry.offsetBytes }),
    ...(entry.offsetSamples === undefined ? {} : { offsetSamples: entry.offsetSamples }),
    startSample: entry.gapStart,
    endSample: entry.gapEnd,
    atSample: entry.atSample,
    aligned: entry.aligned !== false,
    ...(entry.overflow === true ? { overflow: true } : {}),
    ...(entry.taintToEnd === true ? { taintToEnd: true } : {}),
    ...(Number.isInteger(entry.droppedBreaks) ? { droppedBreaks: entry.droppedBreaks } : {}),
    reason: entry.reasons[0],
    reasons: [...entry.reasons],
  }));
  return {
    ok: true,
    value: {
      captureId,
      generation,
      width,
      channels: perChannel,
      sampleBaseOffset: base,
      oldestSampleOffset: base,
      newestSampleOffset: totalSamples,
      sampleStart: base + start,
      sampleEnd: base + limitWindow,
      samplesScanned,
      totalSamples,
      rate,
      precision: 'sample',
      uncertaintySamples: 1,
      truncated: unpacked.truncatedBytes > 0,
      truncatedBytes: unpacked.truncatedBytes,
      complete: resultComplete,
      integrity,
      segments,
      segmentCount: segments.length,
      gapRanges: layout.gapRanges,
      gaps: layout.gapRanges,
      breaks: breaksValue,
      completeness: {
        complete: resultComplete,
        reasons: completenessReasons,
        breakReasons,
        integrityReasons,
        gapCount: layout.gapRanges.length,
        breakCount: layout.breaksInWindow.length,
        segmentCount: segments.length,
      },
      incompleteReasons: completenessReasons,
      completenessReasons,
      reasons: completenessReasons,
    },
  };
}
