/**
 * Dedicated worker thread for the optional logic analyzer WinUSB transport.
 *
 * The worker owns every synchronous koffi WinUsb_ReadPipe / WinUsb_WritePipe
 * call so the host event loop (timers, HTTP, STOP and close) stays responsive.
 * The main thread can always terminate this worker when close exceeds its
 * bounded budget.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createWinUsbApi, importKoffi } from './logic-winusb-transport.js';
import { runWinUsbIoWorker, serializeWinUsbError } from './logic-winusb-io.js';

const config = workerData !== null && typeof workerData === 'object' ? workerData : {};

try {
  const api = createWinUsbApi(await importKoffi());
  runWinUsbIoWorker(parentPort, api, config);
} catch (error) {
  try {
    parentPort.postMessage({ type: 'fatal', error: serializeWinUsbError(error) });
  } catch { /* main thread already gone */ }
  try { parentPort.close(); } catch { /* best effort */ }
  process.exitCode = 1;
}
