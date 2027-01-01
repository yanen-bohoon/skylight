/**
 * Offline fake native API module seam for exercising the real production
 * WinUSB worker entry (host/logic-winusb-worker.js) without koffi, WinUSB or
 * any physical device. Never loads koffi/COM/real devices.
 */

import {
  FAKE_COUNTER_LENGTH,
  createFakeWinUsbApi,
} from './logic-winusb-fake-api.mjs';

export function createNativeApi() {
  const counters = new Int32Array(FAKE_COUNTER_LENGTH);
  return createFakeWinUsbApi({
    readResults: [
      { ok: true, bytes: [0x11, 0x22, 0x33] },
      { ok: false, errno: 121 },
      { ok: true, bytes: [0x44, 0x55] },
      { ok: false, errno: 1167 },
    ],
    writeResults: [
      { ok: true },
      { ok: false, errno: 1167 },
    ],
  }, counters, null);
}
