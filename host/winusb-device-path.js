/**
 * Windows WinUSB/USB 设备接口路径严格解析（L1，纯数据，不访问真实设备）。
 *
 * 仅接受实际 USB 复合接口路径形态：
 *   \\?\usb#vid_xxxx&pid_xxxx&mi_xx#<instance>#{<interface-guid>}
 * - 必须显式包含接口号 `&mi_xx`，无 MI 的父节点/非复合路径一律拒绝；
 * - 接口号与接口 GUID 必须命中调用方 profile 的显式白名单（默认标准为 MI_00 +
 *   USB 设备接口 GUID），避免把任意 GUID/MI 当成 CMSIS-DAP v2；
 * - 实例段只允许 `[A-Za-z0-9&_-]`，拒绝 `.`/`..`、百分号转义、花括号、冒号/分号/等号/逗号
 *   与控制字符，防止路径穿越或伪造形态；
 * - 解析结果只提供路径证据，不推断序列号。
 */

export const WINUSB_STANDARD_INTERFACE_GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
export const WINUSB_STANDARD_INTERFACE_NUMBER = '00';

const WINUSB_PATH_MAX_LENGTH = 1024;
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PATH_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const WINUSB_DEVICE_PATH_PATTERN = /^\\\\\?\\usb#vid_([0-9a-f]{4})&pid_([0-9a-f]{4})(?:&mi_([0-9a-f]{2}))?#([A-Za-z0-9&_-]{1,128})#\{([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}$/i;
const INTERFACE_NUMBER_PATTERN = /^[0-9A-Fa-f]{2}$/;

function pathError(reason, message, details = {}) {
  return {
    ok: false,
    error: {
      code: 'probe/invalid-path',
      reason,
      message,
      details: { ...details, reason },
    },
  };
}

function configError(message, details = {}) {
  return {
    ok: false,
    error: {
      code: 'probe/invalid-path-config',
      reason: 'winusb-parser-config-invalid',
      message,
      details: { ...details, reason: 'winusb-parser-config-invalid' },
    },
  };
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeAllowedGuids(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string') return null;
    const normalized = value.toLowerCase();
    if (!GUID_PATTERN.test(normalized)) return null;
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

function normalizeAllowedInterfaces(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string' || !INTERFACE_NUMBER_PATTERN.test(value)) return null;
    const normalized = value.toUpperCase();
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

function isPathCanonicalizer(value) {
  let text = value;
  if (text.startsWith('\\\\?\\') || text.startsWith('\\\\.\\')) text = text.slice(4);
  return text.length > 0 ? text.toUpperCase() : null;
}

export function parseWinUsbInterfacePath(value, options = {}) {
  if (!isPlainRecord(options)) {
    return configError('WinUSB path parser options must be a plain object');
  }
  let interfaceGuids;
  let interfaceNumbers;
  try {
    interfaceGuids = Object.prototype.hasOwnProperty.call(options, 'interfaceGuids') && options.interfaceGuids !== undefined
      ? options.interfaceGuids
      : [WINUSB_STANDARD_INTERFACE_GUID];
    interfaceNumbers = Object.prototype.hasOwnProperty.call(options, 'interfaceNumbers') && options.interfaceNumbers !== undefined
      ? options.interfaceNumbers
      : [WINUSB_STANDARD_INTERFACE_NUMBER];
  } catch {
    return configError('WinUSB path parser options could not be read');
  }
  const allowedGuids = normalizeAllowedGuids(interfaceGuids);
  const allowedInterfaces = normalizeAllowedInterfaces(interfaceNumbers);
  if (allowedGuids === null || allowedInterfaces === null) {
    return configError('WinUSB path parser requires valid non-empty interface GUID and interface number allowlists');
  }
  if (typeof value !== 'string') {
    return pathError('winusb-path-invalid', 'WinUSB device path must be a string');
  }
  if (value.length === 0 || value.length > WINUSB_PATH_MAX_LENGTH) {
    return pathError('winusb-path-invalid', 'WinUSB device path is empty or too long');
  }
  if (value !== value.trim() || PATH_CONTROL_PATTERN.test(value)) {
    return pathError('winusb-path-invalid', 'WinUSB device path has padding or control characters');
  }
  const match = WINUSB_DEVICE_PATH_PATTERN.exec(value);
  if (match === null) {
    return pathError('winusb-path-invalid', 'WinUSB device path is malformed', { path: value });
  }
  if (match[3] === undefined) {
    return pathError('winusb-interface-required', 'WinUSB device path requires an explicit &mi_xx interface number', { path: value });
  }
  const vendorId = match[1].toUpperCase();
  const productId = match[2].toUpperCase();
  const interfaceNumber = match[3].toUpperCase();
  const instanceId = match[4];
  const interfaceGuid = match[5].toLowerCase();
  if (!allowedInterfaces.includes(interfaceNumber)) {
    return pathError('winusb-interface-not-allowed', `WinUSB interface MI_${interfaceNumber} is not in the configured allowlist`, {
      path: value,
      interfaceNumber,
    });
  }
  if (!allowedGuids.includes(interfaceGuid)) {
    return pathError('winusb-interface-guid-not-allowed', `WinUSB interface GUID {${interfaceGuid}} is not in the configured allowlist`, {
      path: value,
      interfaceGuid,
    });
  }
  const canonicalPath = isPathCanonicalizer(value);
  if (canonicalPath === null) {
    return pathError('winusb-path-invalid', 'WinUSB device path cannot be canonicalized', { path: value });
  }
  return {
    ok: true,
    value: Object.freeze({
      raw: value,
      canonicalPath,
      pathKey: `winusb:${canonicalPath}`,
      vendorId,
      productId,
      interfaceNumber,
      instanceId,
      interfaceGuid,
    }),
  };
}
