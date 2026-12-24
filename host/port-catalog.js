const KNOWN_USB_DEVICES = new Map([
  ['303A:1001', { kind: 'native', chip: 'ESP32 USB Serial/JTAG' }],
  ['303A:0002', { kind: 'native', chip: 'ESP32 USB OTG CDC' }],
  ['10C4:EA60', { kind: 'bridge', chip: 'CP210x' }],
  ['1A86:7523', { kind: 'bridge', chip: 'CH340' }],
  ['0403:6001', { kind: 'bridge', chip: 'FTDI' }],
  ['0403:6010', { kind: 'bridge', chip: 'FTDI' }],
]);

const COM_PATH_PATTERN = /^COM(\d+)$/i;
const UNKNOWN_DEVICE = { kind: 'unknown', chip: 'Unknown serial' };

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeUsbId(value) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    text = value.toString(16).padStart(4, '0');
  } else {
    text = nonEmptyString(value);
  }
  if (text === null) return null;
  if (/^0x/i.test(text)) text = text.slice(2).trim();
  return text.length > 0 ? text.toUpperCase() : null;
}

function classifyUsbDevice(vendorId, productId) {
  const normalizedVendorId = normalizeUsbId(vendorId);
  const normalizedProductId = normalizeUsbId(productId);
  if (normalizedVendorId === null || normalizedProductId === null) return { ...UNKNOWN_DEVICE };
  const known = KNOWN_USB_DEVICES.get(`${normalizedVendorId}:${normalizedProductId}`);
  return known === undefined ? { ...UNKNOWN_DEVICE } : { ...known };
}

function comNumber(path) {
  const match = COM_PATH_PATTERN.exec(path);
  return match === null ? null : Number.parseInt(match[1], 10);
}

function comparePortPaths(left, right) {
  const leftNumber = comNumber(left);
  const rightNumber = comNumber(right);
  if (leftNumber !== null && rightNumber !== null && leftNumber !== rightNumber) {
    return leftNumber - rightNumber;
  }
  if (leftNumber !== null && rightNumber === null) return -1;
  if (leftNumber === null && rightNumber !== null) return 1;
  return left.localeCompare(right, 'en', { numeric: true, sensitivity: 'base' });
}

/**
 * `stableId` falls back to the COM path when a port has no pnpId/serialNumber.
 * That fallback is display-only and never a physical identity: callers in the
 * session/service layers filter path-shaped ids out before auto-reuse or
 * recovery (`isStrongIdentity`), so plugging another board into the same COM
 * port cannot claim the old session.
 */
function toPortInfo(raw) {
  if (raw === null || typeof raw !== 'object') return null;

  const path = nonEmptyString(raw.path);
  if (path === null || !COM_PATH_PATTERN.test(path)) return null;

  const pnpId = nonEmptyString(raw.pnpId);
  const serialNumber = nonEmptyString(raw.serialNumber);
  const vendorId = normalizeUsbId(raw.vendorId);
  const productId = normalizeUsbId(raw.productId);
  const classification = classifyUsbDevice(vendorId, productId);

  const stableId = pnpId ?? serialNumber ?? path;
  return {
    path,
    name: nonEmptyString(raw.friendlyName) ?? path,
    manufacturer: nonEmptyString(raw.manufacturer),
    serialNumber,
    pnpId,
    vendorId,
    productId,
    kind: classification.kind,
    chip: classification.chip,
    stableId: pnpId ?? serialNumber ?? path,
  };
}

function dedupePorts(ports) {
  // 只折叠逐字段完全相同的重复枚举项。同一 path 上出现不同身份、或同一
  // 身份出现在多个 path 上，都是必须保留给上层做安全判定的冲突信息——提前
  // 丢弃会让 COM7 上的 A/B 或 COM7+COM8 上的 A 看起来像唯一目标。
  const seen = new Set();
  const result = [];

  for (const port of ports) {
    const key = [
      port.path.toUpperCase(),
      port.stableId.toUpperCase(),
      port.pnpId === null ? '' : port.pnpId.toUpperCase(),
      port.serialNumber === null ? '' : port.serialNumber.toUpperCase(),
    ].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(port);
  }

  return result;
}

/**
 * 端口目录扫描缓存：全主机唯一的新鲜度/节流/合并实现。
 *
 * - `list()`：读口（ports.list / presence watch）。合并进行中的扫描，允许在
 *   最小间隔内返回最近一次成功结果；扫描失败时**拒绝**，绝不把旧结果冒充新结果。
 * - `discover()`：打开/重连/身份解析用的 fresh 轮。合并进行中的扫描；若最近一次
 *   扫描仍在最小间隔内，等待下一轮共享扫描（不会各自触发枚举）。
 * - `verify()`：执行前检查专用的严格轮。结果必须来自**调用之后启动**且成功的扫描：
 *   不加入调用前已在进行的扫描，不返回缓存，错误、取消（dispose）或过旧结果一律拒绝。
 * - `dispose()`：拒绝所有在飞/排队的调用方并停止定时器。
 */
export const DEFAULT_PORT_SCAN_INTERVAL_MS = 250;

function disposedCatalogError() {
  const error = new Error('port catalog has been disposed');
  error.name = 'AbortError';
  error.code = 'catalog/disposed';
  return error;
}

function staleCatalogError() {
  const error = new Error('port catalog scan started before the checkpoint');
  error.code = 'catalog/stale';
  return error;
}

export function createPortCatalog({
  list,
  minIntervalMs = DEFAULT_PORT_SCAN_INTERVAL_MS,
  now = Date.now,
} = {}) {
  if (typeof list !== 'function') throw new TypeError('createPortCatalog requires a list function');
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
    throw new TypeError('minIntervalMs must be a non-negative number');
  }
  let disposed = false;
  let inflight = null;
  let lastAt = -Number.POSITIVE_INFINITY;
  let lastPorts = null;
  let next = null;

  const startScan = () => {
    if (disposed) return Promise.reject(disposedCatalogError());
    const deferred = Promise.withResolvers();
    const record = { promise: deferred.promise, deferred, startedAt: now() };
    inflight = record;
    Promise.resolve()
      .then(() => list())
      .then(
        (ports) => {
          if (disposed) {
            deferred.reject(disposedCatalogError());
            return;
          }
          if (!Array.isArray(ports)) {
            deferred.reject(new TypeError('port catalog list must return an array'));
            return;
          }
          lastAt = now();
          lastPorts = ports;
          deferred.resolve(ports);
        },
        (error) => {
          deferred.reject(disposed ? disposedCatalogError() : error);
        },
      )
      .finally(() => {
        if (inflight === record) inflight = null;
      });
    return deferred.promise;
  };

  const startNextScanFor = (entry) => {
    if (entry.started) return;
    if (disposed) {
      if (next === entry) next = null;
      entry.reject(disposedCatalogError());
      return;
    }
    if (inflight !== null) {
      const current = inflight;
      current.promise.then(
        () => startNextScanFor(entry),
        () => startNextScanFor(entry),
      );
      return;
    }
    entry.started = true;
    if (next === entry) next = null;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const scan = startScan();
    scan.then(entry.resolve, entry.reject);
  };

  const makeNextEntry = () => {
    const deferred = Promise.withResolvers();
    return {
      promise: deferred.promise,
      resolve: deferred.resolve,
      reject: deferred.reject,
      timer: null,
      started: false,
    };
  };

  const scheduleNext = (delayMs) => {
    if (disposed) return Promise.reject(disposedCatalogError());
    if (next !== null) return next.promise;
    const entry = makeNextEntry();
    next = entry;
    if (delayMs > 0 && typeof setTimeout === 'function') {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        startNextScanFor(entry);
      }, delayMs);
      entry.timer.unref?.();
    } else {
      startNextScanFor(entry);
    }
    return entry.promise;
  };

  const waitForNextScan = () => {
    if (disposed) return Promise.reject(disposedCatalogError());
    if (next !== null) return next.promise;
    if (inflight === null) return null;
    const entry = makeNextEntry();
    next = entry;
    const current = inflight;
    current.promise.then(
      () => startNextScanFor(entry),
      () => startNextScanFor(entry),
    );
    return entry.promise;
  };

  return {
    list() {
      if (disposed) return Promise.reject(disposedCatalogError());
      // 读口（ports.list / presence watch）保留旧有的空列表回退：枚举失败不把
      // 面板变成错误页，但绝不刷新 lastAt/lastPorts，也不把旧结果当成新结果。
      // 执行前检查走 verify()，那里错误必须阻断。
      const settle = (promise) => promise.catch((error) => {
        if (disposed) throw disposedCatalogError();
        return [];
      });
      if (inflight !== null) return settle(inflight.promise);
      const elapsed = now() - lastAt;
      if (lastPorts !== null && elapsed >= 0 && elapsed < minIntervalMs) {
        return Promise.resolve(lastPorts);
      }
      return settle(startScan());
    },
    discover() {
      if (disposed) return Promise.reject(disposedCatalogError());
      if (inflight !== null) return inflight.promise;
      if (next !== null) return next.promise;
      const elapsed = now() - lastAt;
      if (lastPorts !== null && elapsed >= 0 && elapsed < minIntervalMs) {
        return scheduleNext(minIntervalMs - elapsed);
      }
      return startScan();
    },
    verify() {
      if (disposed) return Promise.reject(disposedCatalogError());
      const checkpoint = now();
      const pending = waitForNextScan();
      if (pending !== null) {
        return pending.then((ports) => {
          if (disposed) throw disposedCatalogError();
          return ports;
        });
      }
      const promise = startScan();
      const record = inflight;
      return promise.then((ports) => {
        if (disposed) throw disposedCatalogError();
        if (record !== null && record.startedAt < checkpoint) throw staleCatalogError();
        return ports;
      });
    },
    dispose() {
      disposed = true;
      if (next !== null) {
        const entry = next;
        next = null;
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        entry.reject(disposedCatalogError());
      }
      if (inflight !== null) {
        const record = inflight;
        inflight = null;
        record.deferred.reject(disposedCatalogError());
      }
      lastPorts = null;
    },
  };
}

function throwIfAborted(signal) {
  if (signal?.aborted === true) {
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    throw error;
  }
}

/**
 * Enumerate serial ports and normalize them into the Serial Log PortInfo shape.
 * The caller injects `list` so the catalog can be tested without hardware.
 *
 * @param {{ list: () => Promise<Array<object>>, signal?: AbortSignal }} options
 * @returns {Promise<Array<{path: string, name: string, manufacturer: string | null, serialNumber: string | null, pnpId: string | null, vendorId: string | null, productId: string | null, kind: 'native' | 'bridge' | 'unknown', chip: string, stableId: string}>>}
 */
export async function listPorts({ list, signal } = {}) {
  if (typeof list !== 'function') {
    throw new TypeError('listPorts requires a list function');
  }

  throwIfAborted(signal);
  const rawPorts = await list();
  throwIfAborted(signal);

  if (!Array.isArray(rawPorts)) return [];

  const ports = [];
  for (const rawPort of rawPorts) {
    const port = toPortInfo(rawPort);
    if (port !== null) ports.push(port);
  }

  ports.sort((left, right) => comparePortPaths(left.path, right.path));
  return dedupePorts(ports);
}
