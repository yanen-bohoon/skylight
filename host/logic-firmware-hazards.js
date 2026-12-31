/**
 * High-risk firmware findings surfaced by the item 326 backend review.
 *
 * These are structured record/report data only: the backend does not modify
 * SkylightProbe_U5 M1.1 firmware. Each item needs HNQ/firmware confirmation
 * before any real-device integration is separately authorized.
 */

export const LOGIC_FIRMWARE_HAZARDS = Object.freeze([
  Object.freeze({
    id: 'FW-LA-01',
    severity: 'high',
    title: 'stream ring drop_to overwrite race when available==16 at slot0 DMA',
    finding: 'When the bounded stream ring has exactly 16 bytes available and slot0 is being overwritten by DMA, drop_to can advance past the slot being written; a host-visible chunk may include bytes from the next DMA overwrite without a matching sequence gap.',
    hostMitigation: [
      'bounded host ring counts every overwritten byte as hostRingOverwritten',
      'integrity.ok requires zero hostRingOverwritten, zero stream_dropped_bytes and zero seq gaps',
      'fake transport test simulates the exact available==16/slot0 overwrite race and asserts conservative incomplete reasons',
    ],
    requiresFirmwareConfirmation: true,
    firmwareChangeAllowedInThisItem: false,
  }),
  Object.freeze({
    id: 'FW-LA-02',
    severity: 'high',
    title: 'repeated START relies on restore_pins without reconfiguring pins',
    finding: 'restore_pins runs after STOP so a repeated START without a full pin reconfigure can leave PSSI pins in a stale mode.',
    hostMitigation: [
      'every START_BURST and START_STREAM sends a full 20-byte LA_CONFIG first, even when config is unchanged',
      'tests assert CONFIG precedes every START command sequence',
    ],
    requiresFirmwareConfirmation: true,
    firmwareChangeAllowedInThisItem: false,
  }),
  Object.freeze({
    id: 'FW-LA-03',
    severity: 'high',
    title: 'start_stream does not clear STAT_FLAGS/OVR and COMPLETE coexists with PSSI OVR',
    finding: 'STAT_FLAGS and the PSSI overflow counter are not cleared at start_stream; COMPLETE can be reported while the overflow counter still holds a previous non-zero value.',
    hostMitigation: [
      'integrity never trusts COMPLETE or state alone',
      'integrity checks pssi_ovr_count, dma_error_count, stream_dropped_bytes, dma_ht_count, dma_tc_count, flags, read_bytes_sent, stream_bytes_sent, stream_chunks, samples_captured, bytes_captured, capture_cycles and clk_actual_hz',
      'any non-zero OVR/TIMEOUT/DMA_ERR flag or counter keeps integrity.ok false while samples remain readable',
    ],
    requiresFirmwareConfirmation: true,
    firmwareChangeAllowedInThisItem: false,
  }),
  Object.freeze({
    id: 'FW-LA-04',
    severity: 'high',
    title: 'STOP is asynchronous and stream STOP must drain queued SKYL nodes before the response',
    finding: 'BURST_RUNNING blocks control for up to ~2s; stream STOP drains all complete SKYL nodes before sending the SKY1 response. A timeout or USB reset may leave the capture running with no interruptible stop acknowledgement.',
    hostMitigation: [
      'host keeps pumping and parsing SKYL frames during STOP instead of pausing reads',
      'STOP timeout/disconnect marks captureState unknown and dirty; host does not assume stopped and never blindly resends START',
      'read-only LA_STATUS reconcile is required before another write; close attempts STOP once more',
    ],
    requiresFirmwareConfirmation: true,
    firmwareChangeAllowedInThisItem: false,
  }),
  Object.freeze({
    id: 'FW-LA-05',
    severity: 'high',
    title: 'READ_BURST alignment/truncation/state-gate and timing-source boundaries',
    finding: 'Firmware READ_BURST accepts unaligned reads, returns truncated success past captured bytes, has no state gate, and the empty-payload documentation disagrees with implementation; GPDMA CH4 reset LLI, 32-bit DWT wrap, self-clock, external clock and 25 MSPS operation remain unverified on hardware.',
    hostMitigation: [
      'adapter enforces READ_BURST only after burst_done/stream_stopped and 16-bit even offset/len',
      'truncation is exposed as an integrity fact (truncated/truncatedBytes), not an error or silent success',
      'seconds are emitted only for TIM4 clk_actual_hz>0 or an explicitly calibrated external rate; self-clock returns sample indices only',
      'capture_cycles is reported as approximate 160 MHz DWT with ~26.84s wrap and software overhead, never as exact edge time',
    ],
    requiresFirmwareConfirmation: true,
    firmwareChangeAllowedInThisItem: false,
  }),
]);

export const LOGIC_FIRMWARE_HAZARD_IDS = Object.freeze(LOGIC_FIRMWARE_HAZARDS.map((item) => item.id));
