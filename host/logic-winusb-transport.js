/**
 * Production SkylightProbe_U5 WinUSB transport (IF5 control interface).
 *
 * - Native Win32/WinUSB calls run in-process through lazily-loaded koffi FFI;
 *   no external process is spawned per frame, read or write.
 * - Nothing here runs at import time: koffi, WinUSB and device handles are
 *   only touched when enumerateLogicDevices()/transport.open() is called on
 *   Windows. Tests inject fake transports and never call these defaults.
 * - Device match is strict: interface GUID, MI_05, class 0xFF, exactly the
 *   0x06/0x86 Bulk endpoints with MPS 512, VID/PID 1209:0001 and a 24-hex
 *   serial number. Missing/multiple matches stay fail-closed in the adapter.
 */

import {
  SKYLIGHT_DEVICE,
  SKY_STATUS,
} from './logic-contract.js';
import { parseWinUsbInterfacePath } from './winusb-device-path.js';

const USB_DEVICE_INTERFACE_GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
const DIGCF_PRESENT = 0x00000002;
const DIGCF_DEVICEINTERFACE = 0x00000010;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x00000001;
const FILE_SHARE_WRITE = 0x00000002;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_SEM_TIMEOUT = 121;
const PIPE_TRANSFER_TIMEOUT = 0x03;
const USB_STRING_DESCRIPTOR_TYPE = 3;
const BULK_PIPE_TYPE = 2;
const READ_BUFFER_BYTES = 16384;
const IF5_PIPE_OUT = 0x06;
const IF5_PIPE_IN = 0x86;

function parseGuid(text) {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i.exec(text);
  if (match === null) throw new TypeError(`invalid GUID ${String(text)}`);
  const data4 = [];
  for (let index = 0; index < 8; index += 1) {
    data4.push(Number.parseInt(match[5].slice(index * 2, index * 2 + 2), 16));
  }
  return {
    Data1: Number.parseInt(match[1], 16),
    Data2: Number.parseInt(match[2], 16),
    Data3: Number.parseInt(match[3], 16),
    Data4: data4,
  };
}

function normalizeApiModule(moduleValue) {
  return moduleValue?.default ?? moduleValue;
}

async function importKoffi() {
  const imported = await import('koffi');
  const koffi = normalizeApiModule(imported);
  if (koffi === null || typeof koffi?.load !== 'function') {
    throw new Error('koffi native FFI module is not available');
  }
  return koffi;
}

/** Bind the Win32/SetupAPI/WinUSB functions used by enumeration and I/O. */
export function createWinUsbApi(koffiModule) {
  const koffi = normalizeApiModule(koffiModule);
  if (koffi === null || typeof koffi?.load !== 'function') {
    throw new Error('koffi native FFI module is not available');
  }
  const kernel32 = koffi.load('kernel32.dll');
  const setupapi = koffi.load('setupapi.dll');
  const winusb = koffi.load('winusb.dll');
  const GUID = koffi.struct('GUID', {
    Data1: 'uint32',
    Data2: 'uint16',
    Data3: 'uint16',
    Data4: koffi.array('uint8', 8),
  });
  const SP_DEVICE_INTERFACE_DATA = koffi.struct('SP_DEVICE_INTERFACE_DATA', {
    cbSize: 'uint32',
    InterfaceClassGuid: GUID,
    Flags: 'uint32',
    Reserved: 'uintptr',
  });
  const USB_INTERFACE_DESCRIPTOR = koffi.struct('USB_INTERFACE_DESCRIPTOR', {
    bLength: 'uint8',
    bDescriptorType: 'uint8',
    bInterfaceNumber: 'uint8',
    bAlternateSetting: 'uint8',
    bNumEndpoints: 'uint8',
    bInterfaceClass: 'uint8',
    bInterfaceSubClass: 'uint8',
    bInterfaceProtocol: 'uint8',
    iInterface: 'uint8',
  });
  const WINUSB_PIPE_INFORMATION = koffi.struct('WINUSB_PIPE_INFORMATION', {
    PipeType: 'int32',
    PipeId: 'uint8',
    MaximumPacketSize: 'uint16',
    Interval: 'uint8',
  });
  return {
    koffi,
    GUID,
    SP_DEVICE_INTERFACE_DATA,
    USB_INTERFACE_DESCRIPTOR,
    WINUSB_PIPE_INFORMATION,
    CreateFileW: kernel32.func('__stdcall', 'CreateFileW', 'void*', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']),
    CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'bool', ['void*']),
    GetLastError: kernel32.func('__stdcall', 'GetLastError', 'uint32', []),
    SetupDiGetClassDevsW: setupapi.func('__stdcall', 'SetupDiGetClassDevsW', 'void*', ['void*', 'str16', 'void*', 'uint32']),
    SetupDiEnumDeviceInterfaces: setupapi.func('__stdcall', 'SetupDiEnumDeviceInterfaces', 'bool', ['void*', 'void*', 'uint32', 'void*', 'void*']),
    SetupDiGetDeviceInterfaceDetailW: setupapi.func('__stdcall', 'SetupDiGetDeviceInterfaceDetailW', 'bool', ['void*', 'void*', 'void*', 'uint32', 'void*', 'void*']),
    SetupDiDestroyDeviceInfoList: setupapi.func('__stdcall', 'SetupDiDestroyDeviceInfoList', 'bool', ['void*']),
    WinUsb_Initialize: winusb.func('__stdcall', 'WinUsb_Initialize', 'bool', ['void*', koffi.out(koffi.pointer('void'))]),
    WinUsb_Free: winusb.func('__stdcall', 'WinUsb_Free', 'bool', ['void*']),
    WinUsb_QueryInterfaceSettings: winusb.func('__stdcall', 'WinUsb_QueryInterfaceSettings', 'bool', ['void*', 'uint8', 'void*']),
    WinUsb_QueryPipe: winusb.func('__stdcall', 'WinUsb_QueryPipe', 'bool', ['void*', 'uint8', 'uint8', 'void*']),
    WinUsb_GetDescriptor: winusb.func('__stdcall', 'WinUsb_GetDescriptor', 'bool', ['void*', 'uint8', 'uint8', 'uint16', 'void*', 'uint32', koffi.out(koffi.pointer('uint32'))]),
    WinUsb_SetPipePolicy: winusb.func('__stdcall', 'WinUsb_SetPipePolicy', 'bool', ['void*', 'uint8', 'uint32', 'uint32', 'void*']),
    WinUsb_WritePipe: winusb.func('__stdcall', 'WinUsb_WritePipe', 'bool', ['void*', 'uint8', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*']),
    WinUsb_ReadPipe: winusb.func('__stdcall', 'WinUsb_ReadPipe', 'bool', ['void*', 'uint8', 'void*', 'uint32', koffi.out(koffi.pointer('uint32')), 'void*']),
  };
}

function decodeDetailPath(koffi, buffer, length) {
  const start = 4;
  const end = Math.min(buffer.length, Number.isFinite(length) ? length : buffer.length);
  const raw = buffer.subarray(start, end);
  let stop = raw.length;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (raw[index] === 0 && raw[index + 1] === 0) { stop = index; break; }
  }
  return raw.subarray(0, stop).toString('utf16le');
}

function listInterfacePaths(api, guidText) {
  const guid = parseGuid(guidText);
  const guidBuffer = Buffer.alloc(api.koffi.sizeof(api.GUID));
  api.koffi.encode(guidBuffer, api.GUID, guid);
  const infoSet = api.SetupDiGetClassDevsW(guidBuffer, null, null, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE);
  if (!infoSet) return [];
  const paths = [];
  try {
    for (let index = 0; ; index += 1) {
      const interfaceData = { cbSize: api.koffi.sizeof(api.SP_DEVICE_INTERFACE_DATA) };
      if (!api.SetupDiEnumDeviceInterfaces(infoSet, null, guidBuffer, index, interfaceData)) {
        const error = api.GetLastError();
        if (error === 259) break; // ERROR_NO_MORE_ITEMS
        break;
      }
      let required = { value: 0 };
      const detailSize = process.arch === 'x64' || process.arch === 'arm64' ? 8 : 6;
      let detail = Buffer.alloc(detailSize);
      detail.writeUInt32LE(detailSize, 0);
      let ok = api.SetupDiGetDeviceInterfaceDetailW(
        infoSet, api.koffi.as(interfaceData, api.SP_DEVICE_INTERFACE_DATA), detail, detail.length,
        api.koffi.as(required, api.koffi.pointer('uint32')), null,
      );
      if (!ok && api.GetLastError() === ERROR_INSUFFICIENT_BUFFER && required.value > 0) {
        detail = Buffer.alloc(required.value);
        detail.writeUInt32LE(detailSize, 0);
        ok = api.SetupDiGetDeviceInterfaceDetailW(
          infoSet, api.koffi.as(interfaceData, api.SP_DEVICE_INTERFACE_DATA), detail, detail.length,
          api.koffi.as(required, api.koffi.pointer('uint32')), null,
        );
      }
      if (ok) {
        const path = decodeDetailPath(api.koffi, detail, detail.length).replace(/\0+$/u, '');
        if (path !== '') paths.push(path);
      }
    }
  } finally {
    try { api.SetupDiDestroyDeviceInfoList(infoSet); } catch { /* best effort */ }
  }
  return paths;
}

function readSerialNumber(api, interfaceHandle) {
  const descriptor = Buffer.alloc(18);
  const got = [0];
  if (!api.WinUsb_GetDescriptor(interfaceHandle, 1, 0, 0, descriptor, descriptor.length, got) || got[0] < 18) {
    return null;
  }
  const vendorId = descriptor.readUInt16LE(8);
  const productId = descriptor.readUInt16LE(10);
  if (vendorId !== 0x1209 || productId !== 0x0001) return null;
  const serialIndex = descriptor[16];
  if (serialIndex === 0) return null;
  const stringBuffer = Buffer.alloc(256);
  const stringGot = [0];
  if (!api.WinUsb_GetDescriptor(interfaceHandle, USB_STRING_DESCRIPTOR_TYPE, serialIndex, 0x0409, stringBuffer, stringBuffer.length, stringGot)
    || stringGot[0] < 4) {
    return null;
  }
  const length = Math.min(stringGot[0], stringBuffer.length);
  const text = stringBuffer.subarray(2, length - (length % 2)).toString('utf16le').replace(/\0+$/u, '').trim().toUpperCase();
  return /^[0-9A-F]{24}$/.test(text) ? text : null;
}

function queryInterfaceAndPipes(api, interfaceHandle) {
  const settings = {};
  if (!api.WinUsb_QueryInterfaceSettings(interfaceHandle, 0, settings)) return null;
  if (settings.bInterfaceNumber !== 5 || settings.bInterfaceClass !== 0xff
    || settings.bInterfaceSubClass !== 0 || settings.bInterfaceProtocol !== 0) {
    return null;
  }
  const endpoints = [];
  for (let pipeIndex = 0; pipeIndex < settings.bNumEndpoints; pipeIndex += 1) {
    const info = {};
    if (!api.WinUsb_QueryPipe(interfaceHandle, 0, pipeIndex, info)) return null;
    endpoints.push({
      address: info.PipeId,
      type: info.PipeType === BULK_PIPE_TYPE ? 'bulk' : `type-${info.PipeType}`,
      maxPacketSize: info.MaximumPacketSize,
    });
  }
  endpoints.sort((left, right) => left.address - right.address);
  if (endpoints.length !== 2
    || endpoints[0].address !== IF5_PIPE_OUT || endpoints[1].address !== IF5_PIPE_IN
    || endpoints.some((entry) => entry.type !== 'bulk' || entry.maxPacketSize !== 512)) {
    return null;
  }
  return endpoints;
}

function closeQuietly(api, deviceHandle, interfaceHandle) {
  try { if (interfaceHandle) api.WinUsb_Free(interfaceHandle); } catch { /* best effort */ }
  try { if (deviceHandle) api.CloseHandle(deviceHandle); } catch { /* best effort */ }
}

/**
 * Enumerate SkylightProbe_U5 IF5 observations for the logic adapter.
 * Returns only validated-shape observations; missing serial/endpoints/class
 * observations are still returned with invalid/missing fields so the adapter
 * fails closed instead of silently picking another device.
 */
export async function enumerateLogicDevices({ koffiModule = null, api = null, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const resolved = api ?? createWinUsbApi(koffiModule ?? await importKoffi());
  const if5Paths = listInterfacePaths(resolved, SKYLIGHT_DEVICE.interfaceGuid);
  const siblingPaths = listInterfacePaths(resolved, USB_DEVICE_INTERFACE_GUID);
  const siblingByInstance = new Map();
  for (const path of siblingPaths) {
    const parsed = parseWinUsbInterfacePath(path, {
      interfaceGuids: [USB_DEVICE_INTERFACE_GUID],
      interfaceNumbers: ['00', '02', '04'],
    });
    if (parsed.ok !== true) continue;
    const { interfaceNumber, instanceId } = parsed.value;
    const key = instanceId.toUpperCase();
    const entry = siblingByInstance.get(key) ?? {};
    if (interfaceNumber === '00') entry.if0Path = path;
    if (interfaceNumber === '02' || interfaceNumber === '04') entry.cdcPath = path;
    siblingByInstance.set(key, entry);
  }
  const devices = [];
  for (const path of if5Paths) {
    const parsed = parseWinUsbInterfacePath(path, {
      interfaceGuids: [SKYLIGHT_DEVICE.interfaceGuid],
      interfaceNumbers: ['05'],
    });
    if (parsed.ok !== true) {
      devices.push({ interfacePath: path, serialNumber: null });
      continue;
    }
    const deviceHandle = resolved.CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, null);
    if (!deviceHandle) {
      devices.push({ interfacePath: path, serialNumber: null });
      continue;
    }
    let interfaceHandle = null;
    try {
      const out = [null];
      if (!resolved.WinUsb_Initialize(deviceHandle, out) || !out[0]) {
        devices.push({ interfacePath: path, serialNumber: null });
        continue;
      }
      interfaceHandle = out[0];
      const endpoints = queryInterfaceAndPipes(resolved, interfaceHandle);
      const serialNumber = readSerialNumber(resolved, interfaceHandle);
      const instanceKey = parsed.value.instanceId.toUpperCase();
      const sibling = siblingByInstance.get(instanceKey) ?? {};
      const parentCandidate = `USB\\VID_1209&PID_0001\\${instanceKey}`;
      devices.push({
        vendorId: '1209',
        productId: '0001',
        interfaceNumber: 5,
        interfaceClass: 0xff,
        interfaceSubClass: 0,
        interfaceProtocol: 0,
        interfaceGuid: SKYLIGHT_DEVICE.interfaceGuid,
        interfacePath: path,
        serialNumber,
        endpoints: endpoints ?? [],
        if0Path: sibling.if0Path ?? null,
        cdcPath: sibling.cdcPath ?? null,
        cdcParent: sibling.cdcPath ?? parentCandidate,
        parentDeviceId: parentCandidate,
        containerId: null,
      });
    } catch {
      devices.push({ interfacePath: path, serialNumber: null });
    } finally {
      closeQuietly(resolved, deviceHandle, interfaceHandle);
    }
  }
  return devices;
}

/**
 * Create one IF5 WinUSB transport. open() lazily binds koffi/WinUSB; read()
 * and write() call WinUsb_ReadPipe/WinUsb_WritePipe directly in-process.
 */
export function createWinUsbLogicTransport({
  device,
  api = null,
  loadApi = null,
  platform = process.platform,
  maxPacketSize = 512,
  readBufferBytes = READ_BUFFER_BYTES,
} = {}) {
  if (device === null || typeof device !== 'object' || typeof device.path !== 'string') {
    throw new TypeError('createWinUsbLogicTransport requires a normalized logic device with path');
  }
  const path = device.if5Path ?? device.path;
  let resolvedApi = api;
  let deviceHandle = null;
  let interfaceHandle = null;
  let closed = false;
  let readBuffer = null;
  const closeHandlers = new Set();
  const errorHandlers = new Set();

  const ensureApi = async () => {
    if (resolvedApi !== null) return resolvedApi;
    if (typeof loadApi === 'function') {
      resolvedApi = await loadApi();
      return resolvedApi;
    }
    if (platform !== 'win32') throw new Error('WinUSB transport is only available on Windows');
    resolvedApi = createWinUsbApi(await importKoffi());
    return resolvedApi;
  };

  const fail = (error) => {
    for (const handler of errorHandlers) {
      try { handler(error); } catch { /* best effort */ }
    }
  };

  return {
    kind: 'winusb',
    path,
    maxPacketSize,
    async open() {
      if (closed) throw new Error('logic WinUSB transport is closed');
      if (interfaceHandle !== null) return;
      const activeApi = await ensureApi();
      const handle = activeApi.CreateFileW(
        path,
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        null,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        null,
      );
      if (!handle) {
        throw Object.assign(new Error(`CreateFileW failed for logic interface (${activeApi.GetLastError()})`), { code: 'LOGIC_OPEN_FAILED' });
      }
      deviceHandle = handle;
      const out = [null];
      if (!activeApi.WinUsb_Initialize(handle, out) || !out[0]) {
        const errorCode = activeApi.GetLastError();
        try { activeApi.CloseHandle(handle); } catch { /* best effort */ }
        deviceHandle = null;
        throw Object.assign(new Error(`WinUsb_Initialize failed (${errorCode})`), { code: 'LOGIC_WINUSB_INIT_FAILED' });
      }
      interfaceHandle = out[0];
      readBuffer = Buffer.alloc(Math.max(maxPacketSize, Math.min(readBufferBytes, 65536)));
    },
    async write(frame) {
      if (closed || interfaceHandle === null) throw Object.assign(new Error('logic transport is not open'), { code: 'LOGIC_NOT_OPEN' });
      const activeApi = resolvedApi;
      const bytes = frame instanceof Uint8Array ? frame : Uint8Array.from(frame ?? []);
      if (bytes.length === 0) return 0;
      const transferred = [0];
      const ok = activeApi.WinUsb_WritePipe(interfaceHandle, IF5_PIPE_OUT, Buffer.from(bytes), bytes.length, transferred, null);
      if (!ok || transferred[0] !== bytes.length) {
        const errorCode = activeApi.GetLastError();
        const error = Object.assign(new Error(`WinUsb_WritePipe failed (${errorCode})`), { code: 'LOGIC_WRITE_FAILED' });
        fail(error);
        throw error;
      }
      return transferred[0];
    },
    async read({ timeoutMs = 25 } = {}) {
      if (closed || interfaceHandle === null) throw Object.assign(new Error('logic transport is not open'), { code: 'LOGIC_NOT_OPEN' });
      const activeApi = resolvedApi;
      const policy = Buffer.alloc(4);
      policy.writeUInt32LE(Math.max(1, Math.min(0xffffffff, Math.trunc(timeoutMs) || 25)), 0);
      activeApi.WinUsb_SetPipePolicy(interfaceHandle, IF5_PIPE_IN, PIPE_TRANSFER_TIMEOUT, 4, policy);
      const transferred = [0];
      const ok = activeApi.WinUsb_ReadPipe(interfaceHandle, IF5_PIPE_IN, readBuffer, readBuffer.length, transferred, null);
      if (!ok) {
        const errorCode = activeApi.GetLastError();
        if (errorCode === ERROR_SEM_TIMEOUT) return new Uint8Array(0);
        const error = Object.assign(new Error(`WinUsb_ReadPipe failed (${errorCode})`), {
          code: errorCode === 1167 ? 'LOGIC_DISCONNECTED' : 'LOGIC_READ_FAILED',
          win32Error: errorCode,
        });
        fail(error);
        throw error;
      }
      const length = Math.min(transferred[0], readBuffer.length);
      return new Uint8Array(readBuffer.subarray(0, length));
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
    async close() {
      if (closed) return;
      closed = true;
      const activeApi = resolvedApi;
      if (activeApi !== null) closeQuietly(activeApi, deviceHandle, interfaceHandle);
      deviceHandle = null;
      interfaceHandle = null;
      for (const handler of closeHandlers) {
        try { handler('closed'); } catch { /* best effort */ }
      }
    },
  };
}

export const WINUSB_LOGIC_TRANSPORT_EXPORTS = Object.freeze({
  enumerateLogicDevices,
  createWinUsbLogicTransport,
  createWinUsbApi,
  interfaceGuid: SKYLIGHT_DEVICE.interfaceGuid,
  statusOk: SKY_STATUS.OK,
});
