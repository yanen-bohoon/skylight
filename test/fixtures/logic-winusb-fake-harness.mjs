/**
 * Shared-memory harness for offline worker-thread WinUSB transport tests.
 * A real Node worker thread runs the production I/O controller and fake API;
 * the main thread only observes SharedArrayBuffer counters/flags.
 */

import { Worker } from 'node:worker_threads';
import {
  FAKE_COUNTER_LENGTH,
  FAKE_CONTROL_SLOTS,
  FAKE_COUNTER_SLOTS,
  FAKE_READ_BYTES_BASE,
  FAKE_WRITE_BYTES_BASE,
} from './logic-winusb-fake-api.mjs';

export function createFakeWinUsbHarness(fakeConfig = {}) {
  const countersBuffer = new SharedArrayBuffer(FAKE_COUNTER_LENGTH * Int32Array.BYTES_PER_ELEMENT);
  const controlBuffer = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
  const counters = new Int32Array(countersBuffer);
  const control = new Int32Array(controlBuffer);
  const workers = [];

  const workerFactory = (transportConfig) => {
    const worker = new Worker(new URL('./logic-winusb-fake-worker.mjs', import.meta.url), {
      workerData: {
        transport: transportConfig,
        fake: {
          ...fakeConfig,
          counters: countersBuffer,
          control: controlBuffer,
        },
      },
    });
    workers.push(worker);
    return worker;
  };

  return {
    counters,
    control,
    workers,
    workerFactory,
    slot(name) {
      return counters[FAKE_COUNTER_SLOTS[name]];
    },
    writeBytes(length) {
      return Array.from(counters.subarray(FAKE_WRITE_BYTES_BASE, FAKE_WRITE_BYTES_BASE + length));
    },
    readBytes(length) {
      return Array.from(counters.subarray(FAKE_READ_BYTES_BASE, FAKE_READ_BYTES_BASE + length));
    },
    blockRead() {
      Atomics.store(control, FAKE_CONTROL_SLOTS.blockRead, 1);
    },
    unblockRead() {
      Atomics.store(control, FAKE_CONTROL_SLOTS.blockRead, 0);
      Atomics.notify(control, FAKE_CONTROL_SLOTS.blockRead);
    },
    blockWrite() {
      Atomics.store(control, FAKE_CONTROL_SLOTS.blockWrite, 1);
    },
    unblockWrite() {
      Atomics.store(control, FAKE_CONTROL_SLOTS.blockWrite, 0);
      Atomics.notify(control, FAKE_CONTROL_SLOTS.blockWrite);
    },
  };
}
