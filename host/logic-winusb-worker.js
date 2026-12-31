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

function normalizeWorkerConfig(value) {
  return value !== null && typeof value === 'object' ? value : {};
}

export async function loadWinUsbNativeApi(config = {}) {
  if (typeof config.nativeApiModule === 'string' && config.nativeApiModule !== '') {
    const imported = await import(config.nativeApiModule);
    const factory = imported?.createNativeApi ?? imported?.default ?? imported;
    if (typeof factory !== 'function') {
      throw new Error('nativeApiModule must export createNativeApi()');
    }
    const api = await factory({ ...config });
    if (api === null || typeof api !== 'object') {
      throw new Error('nativeApiModule did not return a native API object');
    }
    return api;
  }
  return createWinUsbApi(await importKoffi());
}

export async function startWinUsbWorker({
  port = parentPort,
  config = workerData,
  loadApi = loadWinUsbNativeApi,
} = {}) {
  const normalized = normalizeWorkerConfig(config);
  try {
    const api = await loadApi(normalized);
    if (port === null || typeof port?.on !== 'function') {
      throw new Error('WinUSB worker requires a parent port');
    }
    runWinUsbIoWorker(port, api, normalized);
  } catch (error) {
    try {
      port?.postMessage?.({ type: 'fatal', error: serializeWinUsbError(error) });
    } catch { /* main thread already gone */ }
    try { port?.close?.(); } catch { /* best effort */ }
    process.exitCode = 1;
  }
}

if (parentPort !== null) {
  await startWinUsbWorker();
}
