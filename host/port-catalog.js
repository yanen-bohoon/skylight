const KNOWN_USB_DEVICES = new Map([
  ['303A:1001', { kind: 'native', chip: 'ESP32 USB Serial/JTAG' }],
  ['303A:0002', { kind: 'native', chip: 'ESP32 USB OTG CDC' }],
  ['10C4:EA60', { kind: 'bridge', chip: 'CP210x' }],
  ['1A86:7523', { kind: 'bridge', chip: 'CH340' }],
  ['0403:6001', { kind: 'bridge', chip: 'FTDI' }],
  ['0403:6010', { kind: 'bridge', chip: 'FTDI' }],
]);

const COM_PATH_PATTERN = /^COM(\d+)$/i;
// Windows PnP device instance id（`<enumerator>\<device-id>\<instance>`，如
// `USB\VID_303A&PID_1001\a1b2c3`）：约定不区分大小写。只认三段实例 id 形态，
// 序列号（哪怕带连字符/字母大小写）不会因此被改写。
const PNP_INSTANCE_PATTERN = /^[^\\\s]+\\[^\\\s]+\\[^\\\s]+$/;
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
 * 按标识来源统一的身份判据（去重与唯一性共用同一份规则）：
 *
 * - PnP 实例 id：Windows PnP device instance id 不区分大小写，统一成大写；
 * - 序列号：大小写敏感，按原值精确比较（`A` 与 `a` 是两枚不同身份）；
 * - 没有 pnpId/serialNumber 时回退到 COM 路径：路径不区分大小写，统一成大写。
 *
 * 注入目录（测试/旧调用）可能只给 `stableId` 而不给来源字段：保留原值，只把 COM
 * 路径形态规范成大写。
 */
function canonicalPnpId(value) {
  const text = nonEmptyString(value);
  return text === null ? null : text.toUpperCase();
}

function canonicalSerialNumber(value) {
  return nonEmptyString(value);
}

/** 是否为 Windows PnP 设备实例 id 形态（区分大小写语义按不区分处理）。 */
export function isPnpInstanceId(value) {
  const text = nonEmptyString(value);
  return text !== null && PNP_INSTANCE_PATTERN.test(text);
}

export function portIdentity(port) {
  if (port === null || typeof port !== 'object') return null;
  const pnpId = canonicalPnpId(port.pnpId);
  if (pnpId !== null) return pnpId;
  const serialNumber = canonicalSerialNumber(port.serialNumber);
  if (serialNumber !== null) return serialNumber;
  const stableId = nonEmptyString(port.stableId);
  if (stableId !== null) {
    if (COM_PATH_PATTERN.test(stableId)) return stableId.toUpperCase();
    return isPnpInstanceId(stableId) ? stableId.toUpperCase() : stableId;
  }
  const path = nonEmptyString(port.path);
  if (path === null) return null;
  return COM_PATH_PATTERN.test(path) ? path.toUpperCase() : path;
}

/** COM 路径形态的回退身份永远不是强身份：纯路径会话不得据此自动接管设备。 */
export function isStrongPortIdentity(stableId) {
  return typeof stableId === 'string' && stableId.length > 0 && !COM_PATH_PATTERN.test(stableId);
}

/**
 * 请求侧 stableId 归一：trim；COM 路径按不区分大小写统一大写；PnP 实例 id 形态
 * 按 Windows 约定统一大写（绑定、复用、等待与烧录共用同一身份）；序列号保持
 * 原大小写精确匹配。
 */
export function normalizeRequestedIdentity(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (COM_PATH_PATTERN.test(trimmed)) return trimmed.toUpperCase();
  return isPnpInstanceId(trimmed) ? trimmed.toUpperCase() : trimmed;
}

/**
 * 某个目录行是否匹配请求的 stableId。相等判据仍按来源：PnP 来源不区分大小写，
 * 序列号来源精确；没有来源字段的注入行按 stableId 精确比较。
 */
export function portMatchesIdentity(port, stableId) {
  const requested = normalizeRequestedIdentity(stableId);
  if (requested === null || port === null || typeof port !== 'object') return false;
  const identity = portIdentity(port);
  if (identity === null) return false;
  if (identity === requested) return true;
  const pnpId = canonicalPnpId(port.pnpId);
  return pnpId !== null && !COM_PATH_PATTERN.test(requested) && pnpId === requested.toUpperCase();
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

  const stableId = canonicalPnpId(pnpId) ?? canonicalSerialNumber(serialNumber) ?? path.toUpperCase();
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
    stableId,
  };
}

function dedupePorts(ports) {
  // 只折叠逐字段完全相同的重复枚举项。同一 path 上出现不同身份、或同一
  // 身份出现在多个 path 上，都是必须保留给上层做安全判定的冲突信息——提前
  // 丢弃会让 COM7 上的 A/B 或 COM7+COM8 上的 A 看起来像唯一目标。
  //
  // 身份字段按**原值**比较（大小写只在唯一性判据里按来源归一）：PnP `A`/`a`
  // 或序列号 `A`/`a` 是两条需要上层判定冲突的记录，不能在这一步折叠成一条。
  const seen = new Set();
  const result = [];

  for (const port of ports) {
    const key = [
      port.path.toUpperCase(),
      port.stableId,
      port.pnpId === null ? '' : port.pnpId,
      port.serialNumber === null ? '' : port.serialNumber,
    ].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(port);
  }

  return result;
}

/**
 * 身份与端口双向唯一解析：打开、离线恢复、断线重连与烧录执行前检查共用同一判据。
 *
 * - 给出 `stableId`：强身份必须在整份目录中只出现一次，且它所在端口上也只能有
 *   这一条设备记录（同端口另有 B 或其他记录一律 `ambiguous`，绝不挑第一条）。
 * - 未给 `stableId`（纯路径会话）：按路径唯一匹配；该路径上出现带强身份的其它
 *   设备（或端口冲突）时返回 `ambiguous`，不得自动接管。
 *
 * @returns {{status:'missing'} | {status:'ambiguous', matches:Array<{path:string, stableId?:string}>} | {status:'unique', port:object}}
 */
export function resolveUniquePort(ports, { stableId = null, path = null } = {}) {
  const rows = [];
  for (const port of Array.isArray(ports) ? ports : []) {
    if (port === null || typeof port !== 'object') continue;
    if (typeof port.path !== 'string' || port.path.trim() === '') continue;
    rows.push(port);
  }
  const describe = (list) => list.map((port) => {
    const identity = portIdentity(port);
    return {
      path: port.path,
      ...identity === null ? {} : { stableId: identity },
    };
  });
  const requestedId = normalizeRequestedIdentity(stableId);
  if (requestedId !== null) {
    const matches = rows.filter((port) => portMatchesIdentity(port, requestedId));
    if (matches.length === 0) return { status: 'missing' };
    if (matches.length > 1) return { status: 'ambiguous', matches: describe(matches) };
    const target = matches[0];
    const targetPath = target.path.trim().toUpperCase();
    const atTargetPath = rows.filter((port) => port.path.trim().toUpperCase() === targetPath);
    if (atTargetPath.length > 1) return { status: 'ambiguous', matches: describe(atTargetPath) };
    return { status: 'unique', port: target };
  }
  const requestedPath = typeof path === 'string' && path.trim() !== '' ? path.trim().toUpperCase() : null;
  if (requestedPath === null) return { status: 'missing' };
  const atPath = rows.filter((port) => port.path.trim().toUpperCase() === requestedPath);
  if (atPath.length === 0) return { status: 'missing' };
  if (atPath.length > 1) return { status: 'ambiguous', matches: describe(atPath) };
  const row = atPath[0];
  const identity = portIdentity(row);
  if (identity !== null && isStrongPortIdentity(identity)) {
    return { status: 'ambiguous', matches: describe(atPath) };
  }
  return { status: 'unique', port: row };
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
  // 尝试时间与成功缓存分开：失败尝试也属于一次真实枚举，必须限制下一轮
  // discover/list 的频率（连续失败的重连循环不得放大枚举）；lastAt/lastPorts
  // 只在成功后更新，错误绝不回填缓存。
  let lastAttemptAt = -Number.POSITIVE_INFINITY;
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
          lastAttemptAt = lastAt;
          lastPorts = ports;
          deferred.resolve(ports);
        },
        (error) => {
          lastAttemptAt = now();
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
      const at = now();
      const elapsedSuccess = at - lastAt;
      if (lastPorts !== null && elapsedSuccess >= 0 && elapsedSuccess < minIntervalMs) {
        return Promise.resolve(lastPorts);
      }
      const elapsedAttempt = at - lastAttemptAt;
      if (elapsedAttempt >= 0 && elapsedAttempt < minIntervalMs) {
        // 最近一次枚举（成功或失败）还在节流窗口内：失败时没有可返回的新结果，
        // 按读口约定回退空列表，但不再触发一轮新枚举。
        return Promise.resolve([]);
      }
      return settle(startScan());
    },
    discover() {
      if (disposed) return Promise.reject(disposedCatalogError());
      if (inflight !== null) return inflight.promise;
      if (next !== null) return next.promise;
      const elapsedAttempt = now() - lastAttemptAt;
      if (elapsedAttempt >= 0 && elapsedAttempt < minIntervalMs) {
        return scheduleNext(minIntervalMs - elapsedAttempt);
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
