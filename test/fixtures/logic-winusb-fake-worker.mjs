/**
 * Offline fake worker entry: runs the production worker-side WinUSB I/O
 * session against the fake native API in a real worker_threads Worker.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { runWinUsbIoWorker } from '../../host/logic-winusb-io.js';
import {
  FAKE_COUNTER_LENGTH,
  createFakeWinUsbApi,
} from './logic-winusb-fake-api.mjs';

const payload = workerData !== null && typeof workerData === 'object' ? workerData : {};
const counters = payload.fake?.counters instanceof SharedArrayBuffer
  ? new Int32Array(payload.fake.counters)
  : new Int32Array(FAKE_COUNTER_LENGTH);
const control = payload.fake?.control instanceof SharedArrayBuffer
  ? new Int32Array(payload.fake.control)
  : null;

const api = createFakeWinUsbApi(payload.fake ?? {}, counters, control);
runWinUsbIoWorker(parentPort, api, payload.transport ?? {});
