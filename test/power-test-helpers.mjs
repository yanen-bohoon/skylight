import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMK850_COMMAND_IDS, encodeEmk850Frame } from '../host/power-emk850-codec.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

export const EMK_FIXTURE_PATH = path.join(TEST_DIR, 'fixtures', 'power', 'emk850-capture-sanitized.json');
export const EMK_VERSION = 'PA-EMK850+-KL-24090301-00000000';

export function loadEmkFixture() {
  return JSON.parse(readFileSync(EMK_FIXTURE_PATH, 'utf8'));
}

export function hexBytes(hex) {
  return Uint8Array.from(Buffer.from(String(hex), 'hex'));
}

export function le32(value) {
  const unsigned = value < 0 ? value + 0x1_0000_0000 : value;
  return [unsigned & 0xFF, (unsigned >>> 8) & 0xFF, (unsigned >>> 16) & 0xFF, (unsigned >>> 24) & 0xFF];
}

export function versionFrame(version = EMK_VERSION) {
  const bytes = typeof version === 'string'
    ? [...Buffer.from(version, 'ascii')]
    : Array.isArray(version) ? version : [];
  return encodeEmk850Frame(EMK850_COMMAND_IDS.VERSION_RESPONSE, bytes);
}

export function currentFrame(raws) {
  return encodeEmk850Frame(EMK850_COMMAND_IDS.CURRENT_STREAM, raws.flatMap((raw) => le32(raw)));
}

export function voltageFrame(raws) {
  return encodeEmk850Frame(EMK850_COMMAND_IDS.VOLTAGE_STREAM, raws.flatMap((raw) => le32(raw)));
}

export function ackFrame(id, status = 0) {
  return encodeEmk850Frame(id, [status]);
}

export function concatBytes(...chunks) {
  const list = chunks.flatMap((chunk) => Array.from(chunk));
  return Uint8Array.from(list);
}

export function rawFrame(id, len, payload = [], tail = 0x00) {
  // Builds an arbitrary on-wire frame for malformed-input tests. The LEN byte
  // is explicit so tests can send overlong/undersized lengths independently.
  return Uint8Array.from([0xED, 0xFD, len, id, ...payload, tail]);
}

export function fakeDevice({
  path = 'COM_TEST_A',
  vendorId = '0483',
  productId = '5740',
  description = 'EMKCom+',
  pnpId = 'USB\\VID_0483&PID_5740\\TESTA',
  serialNumber = 'TESTA',
  stableId = undefined,
  deviceRef = undefined,
} = {}) {
  return {
    path,
    vendorId,
    productId,
    busReportedDeviceDesc: description,
    pnpId,
    serialNumber,
    ...(stableId === undefined ? {} : { stableId }),
    ...(deviceRef === undefined ? {} : { deviceRef }),
  };
}

/**
 * Fake transport used by all power tests. It records every written byte and
 * lets a responder produce one or more RX chunks synchronously or asynchronously.
 * No physical serial device is ever opened.
 */
export function createFakeTransport({ responder = null, failOpen = null } = {}) {
  const dataListeners = new Set();
  const closeListeners = new Set();
  const errorListeners = new Set();
  const writes = [];
  let openCount = 0;
  let closeCount = 0;
  let isOpen = false;
  const state = { outer: null };

  const transport = {
    writes,
    get openCount() { return openCount; },
    get closeCount() { return closeCount; },
    get isOpen() { return isOpen; },
    get responder() { return state.responder; },
    set responder(fn) { state.responder = fn; },
    async open() {
      openCount += 1;
      if (failOpen !== null) throw failOpen;
      isOpen = true;
    },
    async close() {
      closeCount += 1;
      isOpen = false;
    },
    onData(listener) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    async write(bytes) {
      const list = Array.from(bytes);
      writes.push(list);
      const fn = state.responder;
      if (typeof fn !== 'function') return;
      const produced = await fn(list, transport);
      if (produced === null || produced === undefined) return;
      const chunks = Array.isArray(produced) && produced.every((item) => typeof item === 'number')
        ? [produced]
        : (Array.isArray(produced) ? produced : [produced]);
      for (const chunk of chunks) {
        if (chunk !== null && chunk !== undefined) transport.emitData(chunk);
      }
    },
    emitData(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk);
      for (const listener of [...dataListeners]) listener(bytes);
    },
    emitClose(reason = 'fake-close') {
      isOpen = false;
      for (const listener of [...closeListeners]) listener(reason);
    },
    emitError(error = new Error('fake-error')) {
      for (const listener of [...errorListeners]) listener(error);
    },
    listenerCounts() {
      return { data: dataListeners.size, close: closeListeners.size, error: errorListeners.size };
    },
  };
  state.responder = responder;
  state.outer = transport;
  transport.responder = responder;
  return transport;
}

/** Standard EMK ack responder: answer version with a frame, known commands with status 0 ACK. */
export function emkResponder({
  version = EMK_VERSION,
  versionChunks = null,
  ackStatus = 0,
  silence = new Set(),
  onCommand = null,
} = {}) {
  return async (bytes) => {
    if (onCommand !== null) {
      const custom = await onCommand(bytes);
      if (custom !== undefined) return custom;
    }
    const id = bytes[3];
    if (silence.has(id)) return null;
    if (id === EMK850_COMMAND_IDS.VERSION_QUERY) {
      if (versionChunks !== null) return versionChunks;
      return [versionFrame(version)];
    }
    const ackIds = new Set([
      EMK850_COMMAND_IDS.PAUSE,
      EMK850_COMMAND_IDS.RESUME,
      EMK850_COMMAND_IDS.ONE_KEY_START,
      EMK850_COMMAND_IDS.STOP_OUTPUT,
      EMK850_COMMAND_IDS.SET_RATE,
      EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_ENABLE,
      EMK850_COMMAND_IDS.VOLTAGE_UPLOAD_DISABLE,
    ]);
    if (ackIds.has(id)) return [ackFrame(id, ackStatus)];
    return null;
  };
}

/** Replay the sanitized fixture's stale-RAM chunks around the paused version reply. */
export function pausedVersionChunks(version = undefined) {
  if (version === undefined || version === EMK_VERSION) {
    const fixture = loadEmkFixture();
    return [
      hexBytes(fixture.pausedVersion.staleBeforeHex),
      hexBytes(fixture.pausedVersion.frameHex),
      hexBytes(fixture.pausedVersion.staleAfterHex),
    ];
  }
  const staleBefore = new Uint8Array(64).fill(0x5A);
  const staleAfter = new Uint8Array(64).fill(0xA5);
  return [staleBefore, versionFrame(version), staleAfter];
}
