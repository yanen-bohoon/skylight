/**
 * Sanitized fake SkylightProbe_U5 firmware + in-memory transport for logic tests.
 * Never touches WinUSB, serial ports, COM, or any physical device.
 */

import {
  decodeLaConfig,
  decodeLaReadBurst,
  decodeSky1Frame,
  encodeLaStatus,
  encodeSkylFrame,
  encodeSky1Response,
} from '../host/logic-codec.js';
import {
  LA_CONFIG_FLAGS_ALLOWED,
  LA_STATE,
  LA_STAT_FLAGS,
  LA_WIDTH_16,
  SKY_OPCODES,
  SKY_STATUS,
} from '../host/logic-contract.js';

export const SERIAL_A = '0123456789ABCDEF01234567';
export const SERIAL_B = '89ABCDEF0123456789ABCDEF';
export const IF5_PATH_A = '\\\\?\\usb#vid_1209&pid_0001&mi_05#0123456789abcdef01234567#{56ebf96a-6d25-4d98-9f08-b55f47d5ae1c}';
export const IF0_PATH_A = '\\\\?\\usb#vid_1209&pid_0001&mi_00#0123456789abcdef01234567#{a5dcbf10-6530-11d2-901f-00c04fb951ed}';
export const IF5_PATH_B = '\\\\?\\usb#vid_1209&pid_0001&mi_05#89abcdef0123456789abcdef#{56ebf96a-6d25-4d98-9f08-b55f47d5ae1c}';
export const CDC_PATH_A = '\\\\?\\usb#vid_1209&pid_0001&mi_04#0123456789abcdef01234567#{86e0d1e0-8089-11d0-9ce4-08003e301f73}';

export function sampleDevice(overrides = {}) {
  return {
    vendorId: '1209',
    productId: '0001',
    interfaceNumber: 5,
    interfaceClass: 0xff,
    interfaceGuid: '56ebf96a-6d25-4d98-9f08-b55f47d5ae1c',
    interfacePath: IF5_PATH_A,
    serialNumber: SERIAL_A,
    endpoints: [
      { address: 0x06, type: 'bulk', maxPacketSize: 512 },
      { address: 0x86, type: 'bulk', maxPacketSize: 512 },
    ],
    if0Path: IF0_PATH_A,
    cdcPath: CDC_PATH_A,
    parentDeviceId: 'USB\\VID_1209&PID_0001\\0123456789ABCDEF01234567',
    containerId: '{11111111-2222-3333-4444-555555555555}',
    ...overrides,
  };
}

export function sampleDeviceB(overrides = {}) {
  return sampleDevice({
    serialNumber: SERIAL_B,
    interfacePath: IF5_PATH_B,
    parentDeviceId: 'USB\\VID_1209&PID_0001\\89ABCDEF0123456789ABCDEF',
    containerId: '{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}',
    ...overrides,
  });
}

/** Deterministic sanitized fixture pattern (no real captured data). */
export function fixtureBytes(length, seed = 0x5a) {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (seed + index * 31 + ((index >> 3) & 0x7f)) & 0xff;
  }
  return out;
}

export function createFakeProbeTransport(options = {}) {
  const opts = {
    startDataSeq: 0x1234,
    streamChunkSize: 500,
    readBurstChunkSize: 500,
    stopBehavior: 'ok',
    stopTimeoutMs: null,
    ignoreStart: false,
    startErrorStatus: null,
    startBurstStatusState: null,
    startStreamErrorStatus: null,
    configErrorStatus: null,
    readBurstErrorStatus: null,
    onRequest: null,
    corruptReadBurst: null,
    sampleData: null,
    streamData: null,
    ...options,
  };
  const queue = [];
  let pendingRead = null;
  let open = true;
  let closeHandler = null;
  let errorHandler = null;
  const requests = [];
  const writes = [];
  let dataSeq = opts.startDataSeq & 0xffff;
  let config = null;
  let state = LA_STATE.IDLE;
  let status = {
    state: LA_STATE.IDLE,
    width: 8,
    clk_src: 0,
    sample_count_req: 0,
    samples_captured: 0,
    bytes_captured: 0,
    capture_cycles: 0,
    pssi_ovr_count: 0,
    dma_error_count: 0,
    stream_bytes_sent: 0,
    stream_chunks: 0,
    stream_dropped_bytes: 0,
    dma_ht_count: 0,
    dma_tc_count: 0,
    flags: 0,
    pattern_mask: 0,
    clk_actual_hz: 0,
    read_bytes_sent: 0,
    reserved0: 0,
    reserved1: 0,
  };
  let captureBuffer = new Uint8Array(0);
  let streamedBytes = 0;
  let deferredStopResponse = null;
  let controlCounters = { accepted: 0, invalid: 0, crcErrors: 0, timeout: 0 };

  function pushChunk(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk);
    if (pendingRead !== null) {
      const waiter = pendingRead;
      pendingRead = null;
      clearTimeout(waiter.timer);
      waiter.resolve(bytes);
    } else {
      queue.push(bytes);
    }
  }

  function sendResponse(opcode, seq, statusCode, body = new Uint8Array(0)) {
    pushChunk(encodeSky1Response(opcode, seq, statusCode, body));
  }

  function nextStatus(partial = {}) {
    status = { ...status, ...partial };
    return status;
  }

  function buildStatusBody(partial = {}) {
    return encodeLaStatus(nextStatus(partial));
  }

  function splitChunks(bytes, size) {
    const chunks = [];
    const step = Math.max(1, Math.min(500, size));
    for (let offset = 0; offset < bytes.length; offset += step) {
      chunks.push(bytes.slice(offset, offset + step));
    }
    return chunks;
  }

  function emitSkylPayloads(bytes, size) {
    for (const chunk of splitChunks(bytes, size)) {
      pushChunk(encodeSkylFrame(dataSeq, chunk));
      dataSeq = (dataSeq + 1) & 0xffff;
    }
  }

  function resetCapture(configValue) {
    config = configValue;
    captureBuffer = new Uint8Array(0);
    streamedBytes = 0;
    status = {
      state: LA_STATE.IDLE,
      width: configValue.width,
      clk_src: configValue.clkSrc,
      sample_count_req: configValue.sampleCount,
      samples_captured: 0,
      bytes_captured: 0,
      capture_cycles: 0,
      pssi_ovr_count: 0,
      dma_error_count: 0,
      stream_bytes_sent: 0,
      stream_chunks: 0,
      stream_dropped_bytes: 0,
      dma_ht_count: 0,
      dma_tc_count: 0,
      flags: configValue.width === LA_WIDTH_16 ? LA_STAT_FLAGS.WIDTH16 : 0,
      pattern_mask: configValue.patternMask,
      clk_actual_hz: configValue.clkSrc === 1 ? 1_000_000 : 0,
      read_bytes_sent: 0,
      reserved0: 0,
      reserved1: 0,
    };
  }

  function flagsForStatus() {
    return status.flags;
  }

  function handleRequest(frame) {
    const decoded = decodeSky1Frame(frame, { kind: 1 });
    if (decoded.ok !== true) return;
    const { opcode, seq, payload } = decoded;
    requests.push({ opcode, seq, payload: payload.slice() });
    controlCounters.accepted += 1;
    if (typeof opts.onRequest === 'function') {
      const handled = opts.onRequest({ opcode, seq, payload, fake: fakeApi });
      if (handled === true) return;
    }
    switch (opcode) {
      case SKY_OPCODES.HELLO:
      case SKY_OPCODES.CAPABILITIES: {
        const body = new Uint8Array(20);
        body.set([1, 0, 0, 0], 0);
        body[4] = 7; // features
        body[8] = 0x00; body[9] = 0x10; // max_control 4096
        body[12] = 0; body[13] = 0; // max_stream 0
        body[16] = 0; // time_tick 0
        sendResponse(opcode, seq, SKY_STATUS.OK, body);
        return;
      }
      case SKY_OPCODES.STATUS: {
        const body = new Uint8Array(16);
        body[0] = controlCounters.accepted & 0xff;
        body[4] = controlCounters.invalid & 0xff;
        body[8] = controlCounters.crcErrors & 0xff;
        body[12] = controlCounters.timeout & 0xff;
        sendResponse(opcode, seq, SKY_STATUS.OK, body);
        return;
      }
      case SKY_OPCODES.LA_CONFIG: {
        if (opts.configErrorStatus !== null) {
          sendResponse(opcode, seq, opts.configErrorStatus);
          return;
        }
        const decodedConfig = decodeLaConfig(payload);
        if (decodedConfig === null
          || (decodedConfig.flags & ~LA_CONFIG_FLAGS_ALLOWED) !== 0
          || decodedConfig.reserved !== 0) {
          sendResponse(opcode, seq, SKY_STATUS.BAD_REQUEST);
          return;
        }
        resetCapture(decodedConfig);
        sendResponse(opcode, seq, SKY_STATUS.OK);
        return;
      }
      case SKY_OPCODES.LA_START_BURST: {
        if (config === null) { sendResponse(opcode, seq, SKY_STATUS.BAD_STATE); return; }
        if (opts.startErrorStatus !== null) {
          sendResponse(opcode, seq, opts.startErrorStatus, buildStatusBody({ state: state }));
          return;
        }
        if (opts.ignoreStart) {
          state = LA_STATE.BURST_RUNNING;
          sendResponse(opcode, seq, SKY_STATUS.OK, buildStatusBody({ state: LA_STATE.BURST_RUNNING, flags: flagsForStatus() | LA_STAT_FLAGS.WIDTH16 }));
          return;
        }
        const requested = config.width === LA_WIDTH_16 ? config.sampleCount * 2 : config.sampleCount;
        const data = opts.sampleData !== null ? Uint8Array.from(opts.sampleData) : fixtureBytes(requested, 0x11);
        captureBuffer = data;
        const samples = config.width === LA_WIDTH_16 ? data.length / 2 : data.length;
        state = LA_STATE.BURST_DONE;
        const widthFlag = config.width === LA_WIDTH_16 ? LA_STAT_FLAGS.WIDTH16 : 0;
        const selfFlag = (config.clkSrc === 2 || config.clkSrc === 3) ? LA_STAT_FLAGS.SELF_CLOCK : 0;
        const statusBody = buildStatusBody({
          state: opts.startBurstStatusState ?? state,
          samples_captured: samples,
          bytes_captured: data.length,
          capture_cycles: samples * 5,
          flags: LA_STAT_FLAGS.COMPLETE | widthFlag | selfFlag | flagsForStatus() & ~(LA_STAT_FLAGS.COMPLETE | widthFlag | selfFlag),
        });
        sendResponse(opcode, seq, SKY_STATUS.OK, statusBody);
        return;
      }
      case SKY_OPCODES.LA_START_STREAM: {
        if (config === null) { sendResponse(opcode, seq, SKY_STATUS.BAD_STATE); return; }
        if (config.clkSrc === 2) { sendResponse(opcode, seq, SKY_STATUS.BAD_REQUEST); return; }
        if (opts.startStreamErrorStatus !== null) {
          sendResponse(opcode, seq, opts.startStreamErrorStatus);
          return;
        }
        state = LA_STATE.STREAMING;
        const widthFlag = config.width === LA_WIDTH_16 ? LA_STAT_FLAGS.WIDTH16 : 0;
        const selfFlag = config.clkSrc === 3 ? LA_STAT_FLAGS.SELF_CLOCK : 0;
        const statusBody = buildStatusBody({
          state,
          samples_captured: 0,
          bytes_captured: 0,
          stream_bytes_sent: 0,
          stream_chunks: 0,
          flags: widthFlag | selfFlag,
        });
        sendResponse(opcode, seq, SKY_STATUS.OK, statusBody);
        return;
      }
      case SKY_OPCODES.LA_STOP: {
        if (opts.stopBehavior === 'timeout') {
          deferredStopResponse = { opcode, seq };
          return;
        }
        if (config !== null && state === LA_STATE.BURST_RUNNING) state = LA_STATE.BURST_DONE;
        if (config !== null && state === LA_STATE.STREAMING) state = LA_STATE.STREAM_STOPPED;
        const widthFlag = config?.width === LA_WIDTH_16 ? LA_STAT_FLAGS.WIDTH16 : 0;
        const statusBody = buildStatusBody({
          state,
          samples_captured: config?.width === LA_WIDTH_16 ? Math.floor(streamedBytes / 2) : streamedBytes,
          bytes_captured: streamedBytes,
          stream_bytes_sent: streamedBytes,
          stream_chunks: opts.streamChunkSize > 0 ? Math.ceil(streamedBytes / Math.min(500, opts.streamChunkSize)) : 0,
          flags: (flagsForStatus() & ~LA_STAT_FLAGS.COMPLETE)
            | (state === LA_STATE.STREAM_STOPPED || state === LA_STATE.BURST_DONE ? LA_STAT_FLAGS.COMPLETE : 0)
            | widthFlag | (config?.clkSrc === 3 ? LA_STAT_FLAGS.SELF_CLOCK : 0),
        });
        if (state === LA_STATE.STREAM_STOPPED || state === LA_STATE.BURST_DONE) {
          state = LA_STATE.IDLE;
        }
        sendResponse(opcode, seq, SKY_STATUS.OK, statusBody);
        return;
      }
      case SKY_OPCODES.LA_STATUS: {
        sendResponse(opcode, seq, SKY_STATUS.OK, encodeLaStatus(status));
        return;
      }
      case SKY_OPCODES.LA_READ_BURST: {
        if (opts.readBurstErrorStatus !== null) {
          sendResponse(opcode, seq, opts.readBurstErrorStatus);
          return;
        }
        const req = decodeLaReadBurst(payload);
        if (req === null) { sendResponse(opcode, seq, SKY_STATUS.BAD_REQUEST); return; }
        const { offset, len } = req;
        if (len === 0 || offset >= status.bytes_captured || offset + len > 1_048_576) {
          sendResponse(opcode, seq, SKY_STATUS.BAD_REQUEST);
          return;
        }
        const total = Math.min(len, status.bytes_captured - offset);
        const body = new Uint8Array(8);
        body[0] = total & 0xff; body[1] = (total >> 8) & 0xff; body[2] = (total >> 16) & 0xff; body[3] = (total >> 24) & 0xff;
        status.read_bytes_sent += total;
        sendResponse(opcode, seq, SKY_STATUS.OK, body);
        if (typeof opts.injectReadBurst === 'function') opts.injectReadBurst(fakeApi, { offset, total });
        let slice = captureBuffer.slice(offset, offset + total);
        if (typeof opts.corruptReadBurst === 'function') {
          slice = opts.corruptReadBurst(slice, { offset, total, fake: fakeApi });
        }
        emitSkylPayloads(slice, opts.readBurstChunkSize);
        return;
      }
      default:
        sendResponse(opcode, seq, SKY_STATUS.UNSUPPORTED);
    }
  }

  const transport = {
    open() { open = true; },
    async write(frame) {
      writes.push(Uint8Array.from(frame));
      if (!open) throw new Error('fake transport closed');
      handleRequest(frame);
    },
    read({ timeoutMs = 20 } = {}) {
      if (queue.length > 0) return Promise.resolve(queue.shift());
      if (!open) return Promise.reject(Object.assign(new Error('fake transport closed'), { code: 'ECLOSED' }));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pendingRead !== null && pendingRead.timer === timer) {
            pendingRead = null;
            resolve(new Uint8Array(0));
          }
        }, timeoutMs);
        pendingRead = { resolve, reject, timer, onClose: null };
      });
    },
    onClose(handler) {
      closeHandler = handler;
      return () => { if (closeHandler === handler) closeHandler = null; };
    },
    onError(handler) {
      errorHandler = handler;
      return () => { if (errorHandler === handler) errorHandler = null; };
    },
    close() {
      open = false;
      if (pendingRead !== null) {
        const waiter = pendingRead;
        pendingRead = null;
        clearTimeout(waiter.timer);
        waiter.resolve(new Uint8Array(0));
      }
      closeHandler?.('closed');
    },
    pushRaw(bytes) { pushChunk(bytes); },
    fail(error = new Error('disconnected')) {
      open = false;
      closeHandler?.(error);
      errorHandler?.(error);
    },
  };

  const fakeApi = {
    transport,
    requests,
    writes,
    get state() { return state; },
    get status() { return status; },
    get config() { return config; },
    opts,
    decodeSkylSeq: () => dataSeq,
    setDataSeq(value) { dataSeq = value & 0xffff; },
    nextDataSeq() { return dataSeq; },
    emitStream(bytes, { chunkSize = opts.streamChunkSize } = {}) {
      if (state !== LA_STATE.STREAMING) throw new Error('fake firmware is not streaming');
      const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
      streamedBytes += data.length;
      status.stream_bytes_sent = streamedBytes;
      status.bytes_captured = streamedBytes;
      status.samples_captured = config?.width === LA_WIDTH_16 ? Math.floor(streamedBytes / 2) : streamedBytes;
      emitSkylPayloads(data, chunkSize);
    },
    emitSkylRaw(seq, payload) { pushChunk(encodeSkylFrame(seq, payload)); },
    emitControlRaw(opcode, seq, statusCode = 0, body = new Uint8Array(0)) {
      sendResponse(opcode, seq, statusCode, body);
    },
    respondDeferredStop() {
      if (deferredStopResponse === null) return false;
      const { opcode, seq } = deferredStopResponse;
      deferredStopResponse = null;
      if (config !== null && state === LA_STATE.STREAMING) state = LA_STATE.STREAM_STOPPED;
      if (config !== null && state === LA_STATE.BURST_RUNNING) state = LA_STATE.BURST_DONE;
      const widthFlag = config?.width === LA_WIDTH_16 ? LA_STAT_FLAGS.WIDTH16 : 0;
      const statusBody = buildStatusBody({
        state,
        samples_captured: config?.width === LA_WIDTH_16 ? Math.floor(streamedBytes / 2) : streamedBytes,
        bytes_captured: streamedBytes,
        stream_bytes_sent: streamedBytes,
        stream_chunks: Math.ceil(streamedBytes / 500),
        flags: (flagsForStatus() & ~LA_STAT_FLAGS.COMPLETE)
          | (state === LA_STATE.STREAM_STOPPED || state === LA_STATE.BURST_DONE ? LA_STAT_FLAGS.COMPLETE : 0)
          | widthFlag,
      });
      sendResponse(opcode, seq, SKY_STATUS.OK, statusBody);
      return true;
    },
    setDeviceStatus(partial) {
      status = { ...status, ...partial };
    },
    setState(value) { state = value; },
    countRequests(opcode) { return requests.filter((entry) => entry.opcode === opcode).length; },
  };
  return fakeApi;
}
