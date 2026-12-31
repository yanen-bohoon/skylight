/**
 * 生产默认 CMSIS-DAP v2 (WinUSB) 设备枚举读取器（L1 外部枚举边界，纯代码）。
 *
 * - 只在 Windows 上通过只读 PowerShell 脚本枚举 `USB\VID_xxxx&PID_yyyy&MI_xx\...`
 *   接口实例，并用 WinUSB API 读取真实 USB 设备描述符序列号、连接速度与批量端点
 *   maxPacketSize，构造 `createCmsisDapV2Provider({ readDevices })` 所需的原始观测；
 * - 本模块不直接访问 USB（由脚本在运行时读取）；测试只能在 OS/WinUSB 边界注入假的
 *   PowerShell runner（返回假设备 JSON），不绕过 provider 封存/校验层；
 * - 非 Windows 返回 null（由调用方保持结构化 `winusb-enumeration-provider-missing`）。
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { createCmsisDapV2Provider, CMSIS_DAP_V2_PROBE_PROFILE } from './probe-cmsis-dap-v2.js';
import { probeProfileVidPidWhitelist } from './probe-registry.js';

export const WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_DEFAULT_MS = 20_000;
export const WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_ENV = 'SKYLIGHT_CMSIS_DAP_QUERY_TIMEOUT_MS';
const MAX_TIMEOUT_MS = 2_147_483_647;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export const CMSIS_DAP_V2_READER_SPEED_ERRORS = Object.freeze([
  'device-speed-query-failed',
  'device-speed-length-invalid',
  'device-speed-value-invalid',
  'device-speed-buffer-invalid',
]);
export const CMSIS_DAP_V2_READER_ERRORS = Object.freeze([
  'open-failed',
  'winusb-init-failed',
  'query-failed',
  ...CMSIS_DAP_V2_READER_SPEED_ERRORS,
]);

/** 仅保留白名单内的受限 reader 诊断字段；非法类型/值域返回 null。 */
export function normalizeCmsisDapV2ReaderDiagnostics(value) {
  if (!isPlainObject(value)) return null;
  const diagnostics = {};
  for (const key of ['speedOk', 'speedLen', 'speedValue']) {
    if (!hasOwn(value, key)) continue;
    let raw;
    try {
      raw = value[key];
    } catch {
      return null;
    }
    if (key === 'speedOk') {
      if (typeof raw !== 'boolean') return null;
      diagnostics.speedOk = raw;
    } else if (key === 'speedLen') {
      if (!Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) return null;
      diagnostics.speedLen = raw;
    } else if (raw === null) {
      diagnostics.speedValue = null;
    } else {
      if (!Number.isInteger(raw) || raw < 0 || raw > 0xff) return null;
      diagnostics.speedValue = raw;
    }
  }
  return Object.keys(diagnostics).length > 0 ? diagnostics : null;
}

function defaultPowerShellPath() {
  const systemRoot = textOf(process.env.SystemRoot) ?? textOf(process.env.WINDIR);
  if (systemRoot === null) return 'powershell.exe';
  return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runExecFile(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/**
 * USBD_PIPE_TYPE 枚举（WinUsb_QueryPipe 返回）：Control=0, Isochronous=1, Bulk=2, Interrupt=3。
 * CMSIS-DAP v2 的批量端点必须是 Bulk IN（PipeId 最高位 1），且 WinUsb_QueryPipe 不返回端点 0。
 */
export const WINUSB_PIPE_TYPE_CONTROL = 0;
export const WINUSB_PIPE_TYPE_ISOCHRONOUS = 1;
export const WINUSB_PIPE_TYPE_BULK = 2;
export const WINUSB_PIPE_TYPE_INTERRUPT = 3;
export const USB_ENDPOINT_DIRECTION_IN = 0x80;
export const WINUSB_DEVICE_SPEED_INFORMATION_TYPE = 1;
export const WINUSB_DEVICE_SPEED_MIN = 1;
export const WINUSB_DEVICE_SPEED_MAX = 3;

/**
 * 与脚本内 C# DEVICE_SPEED 校验同构的纯函数：WinUsb_QueryDeviceInformation(DEVICE_SPEED)
 * 官方缓冲为 1 字节 UCHAR；仅当调用成功、返回长度恰为 1、且字节值属于 {1,2,3} 时接受，
 * 只读取首字节，绝不用未初始化高字节拼接成 32 位值。失败时保留结构化诊断并 fail-closed。
 */
export function decodeWinUsbDeviceSpeed({ speedOk = false, speedLen = 0, speedBuffer = null } = {}) {
  const diagnostics = {
    speedOk: speedOk === true,
    speedLen: Number.isInteger(speedLen) ? speedLen : -1,
    speedValue: null,
  };
  if (speedOk !== true) {
    return { ok: false, speed: null, error: 'device-speed-query-failed', diagnostics };
  }
  if (speedLen !== 1) {
    return { ok: false, speed: null, error: 'device-speed-length-invalid', diagnostics };
  }
  const bufferLength = speedBuffer !== null && typeof speedBuffer === 'object' ? speedBuffer.length : undefined;
  if (!Number.isInteger(bufferLength) || bufferLength < 1) {
    return { ok: false, speed: null, error: 'device-speed-buffer-invalid', diagnostics };
  }
  const speedValue = speedBuffer[0];
  if (!Number.isInteger(speedValue) || speedValue < 0 || speedValue > 0xff) {
    return { ok: false, speed: null, error: 'device-speed-buffer-invalid', diagnostics };
  }
  diagnostics.speedValue = speedValue;
  if (speedValue < WINUSB_DEVICE_SPEED_MIN || speedValue > WINUSB_DEVICE_SPEED_MAX) {
    return { ok: false, speed: null, error: 'device-speed-value-invalid', diagnostics };
  }
  return { ok: true, speed: speedValue, error: null, diagnostics };
}

/**
 * 与脚本内 C# 选择逻辑同构的纯函数：只接受 Bulk(2) 且 IN 方向的端点，返回最大包长。
 * 用于单元测试覆盖 PipeType 判定；脚本本身另有静态断言保证常量与分支一致。
 */
export function selectWinUsbBulkInMaxPacketSize(pipes) {
  if (!Array.isArray(pipes)) return 0;
  let maxPacket = 0;
  for (const pipe of pipes) {
    if (pipe === null || typeof pipe !== 'object') continue;
    const pipeType = pipe.pipeType ?? pipe.PipeType;
    const pipeId = pipe.pipeId ?? pipe.PipeId;
    const maxPacketSize = pipe.maximumPacketSize ?? pipe.MaximumPacketSize;
    if (pipeType !== WINUSB_PIPE_TYPE_BULK) continue;
    if (typeof pipeId !== 'number' || !Number.isInteger(pipeId) || pipeId <= 0 || pipeId > 0xff) continue;
    if ((pipeId & USB_ENDPOINT_DIRECTION_IN) === 0) continue;
    if (typeof maxPacketSize !== 'number' || !Number.isInteger(maxPacketSize) || maxPacketSize <= 0) continue;
    if (maxPacketSize > maxPacket) maxPacket = maxPacketSize;
  }
  return maxPacket;
}

/**
 * WinUSB 描述符查询脚本：枚举匹配过滤器的 USB 接口实例，打开对应设备接口路径，
 * 读取 USB device descriptor / string descriptor(iSerialNumber) / DEVICE_SPEED /
 * 批量端点最大包长。任何一步失败都返回 serialStable=false 的观测，让上层 fail-closed。
 */
export const WINDOWS_CMSIS_ENUMERATION_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$filter = ConvertFrom-Json ([string]$env:SKYLIGHT_CMSIS_FILTER)
$source = @"
using System;
using System.Runtime.InteropServices;
public static class SkyCmsisWinUsb {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr templ);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);
  [DllImport("winusb.dll", SetLastError = true)]
  static extern bool WinUsb_Initialize(IntPtr deviceHandle, out IntPtr interfaceHandle);
  [DllImport("winusb.dll", SetLastError = true)]
  static extern bool WinUsb_Free(IntPtr interfaceHandle);
  [DllImport("winusb.dll", SetLastError = true)]
  static extern bool WinUsb_QueryDeviceInformation(IntPtr interfaceHandle, uint informationType, ref uint length, IntPtr buffer);
  [DllImport("winusb.dll", SetLastError = true)]
  static extern bool WinUsb_GetDescriptor(IntPtr interfaceHandle, byte descriptorType, byte index, ushort languageId, byte[] buffer, uint bufferLength, out uint lengthTransferred);
  [DllImport("winusb.dll", SetLastError = true)]
  static extern bool WinUsb_QueryInterfaceSettings(IntPtr interfaceHandle, byte alternateSetting, ref UsbInterfaceDescriptor descriptor);
  [DllImport("winusb.dll", SetLastError = true)]
  static extern bool WinUsb_QueryPipe(IntPtr interfaceHandle, byte alternateSetting, byte pipeIndex, ref WinUsbPipeInformation pipeInfo);

  [StructLayout(LayoutKind.Sequential)]
  struct UsbInterfaceDescriptor {
    public byte bLength; public byte bDescriptorType; public byte bInterfaceNumber; public byte bAlternateSetting;
    public byte bNumEndpoints; public byte bInterfaceClass; public byte bInterfaceSubClass; public byte bInterfaceProtocol; public byte bInterfaceIndex;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct WinUsbPipeInformation {
    public uint PipeType; public byte PipeId; public ushort MaximumPacketSize; public byte Interval;
  }

  public static string Query(string path) {
    const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, FILE_SHARE_READ = 1, FILE_SHARE_WRITE = 2, OPEN_EXISTING = 3, FILE_FLAG_OVERLAPPED = 0x40000000;
    IntPtr fileHandle = CreateFile(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, IntPtr.Zero);
    if (fileHandle == new IntPtr(-1)) return "{\\"error\\":\\"open-failed\\"}";
    IntPtr winUsbHandle;
    try {
      if (!WinUsb_Initialize(fileHandle, out winUsbHandle)) {
        CloseHandle(fileHandle);
        return "{\\"error\\":\\"winusb-init-failed\\"}";
      }
    } catch { CloseHandle(fileHandle); return "{\\"error\\":\\"winusb-init-failed\\"}"; }
    try {
      byte speed = 0;
      uint speedLen = 1;
      IntPtr speedBuf = Marshal.AllocHGlobal(1);
      bool speedOk = false;
      int speedValue = -1;
      try {
        Marshal.WriteByte(speedBuf, 0, 0);
        speedOk = WinUsb_QueryDeviceInformation(winUsbHandle, 1, ref speedLen, speedBuf);
        if (speedOk && speedLen == 1) {
          speedValue = Marshal.ReadByte(speedBuf);
        }
      } finally {
        Marshal.FreeHGlobal(speedBuf);
      }
      if (!speedOk || speedLen != 1 || speedValue < 1 || speedValue > 3) {
        string speedReason = !speedOk ? "device-speed-query-failed"
          : (speedLen != 1 ? "device-speed-length-invalid" : "device-speed-value-invalid");
        return "{\\"ok\\":false,\\"error\\":\\"" + speedReason + "\\",\\"diagnostics\\":{\\"speedOk\\":" + (speedOk ? "true" : "false") + ",\\"speedLen\\":" + speedLen + ",\\"speedValue\\":" + (speedValue >= 0 ? speedValue.ToString() : "null") + "}}";
      }
      speed = (byte)speedValue;

      byte[] dev = new byte[18]; uint got = 0;
      bool devOk = WinUsb_GetDescriptor(winUsbHandle, 1, 0, 0, dev, 18, out got) && got >= 18;
      byte serialIndex = devOk ? dev[16] : (byte)0;
      byte vidLo = devOk ? dev[8] : (byte)0, vidHi = devOk ? dev[9] : (byte)0;
      byte pidLo = devOk ? dev[10] : (byte)0, pidHi = devOk ? dev[11] : (byte)0;
      string serial = "";
      bool stable = false;
      if (devOk && serialIndex != 0) {
        byte[] strBuf = new byte[255]; uint strLen = 0;
        if (WinUsb_GetDescriptor(winUsbHandle, 3, serialIndex, 0x0409, strBuf, 255, out strLen) && strLen > 2) {
          int byteCount = (int)strLen - 2;
          if (byteCount > strBuf.Length - 2) byteCount = strBuf.Length - 2;
          serial = System.Text.Encoding.Unicode.GetString(strBuf, 2, byteCount).TrimEnd('\\0').Trim();
          stable = serial.Length > 0;
        }
      }
      const uint UsbdPipeTypeBulk = 2;
      const byte UsbEndpointDirectionIn = 0x80;
      uint maxPacket = 0;
      bool sawBulkIn = false;
      UsbInterfaceDescriptor iface = new UsbInterfaceDescriptor();
      if (WinUsb_QueryInterfaceSettings(winUsbHandle, 0, ref iface)) {
        for (byte i = 0; i < iface.bNumEndpoints; i++) {
          WinUsbPipeInformation pipe = new WinUsbPipeInformation();
          if (WinUsb_QueryPipe(winUsbHandle, 0, i, ref pipe)) {
            if (pipe.PipeType == UsbdPipeTypeBulk
                && pipe.PipeId != 0
                && (pipe.PipeId & UsbEndpointDirectionIn) != 0
                && pipe.MaximumPacketSize > maxPacket) {
              maxPacket = pipe.MaximumPacketSize;
              sawBulkIn = true;
            }
          }
        }
      }
      if (!sawBulkIn) maxPacket = 0;
      string vid = ((int)vidHi << 8 | vidLo).ToString("X4");
      string pid = ((int)pidHi << 8 | pidLo).ToString("X4");
      return "{\\"ok\\":true,\\"vid\\":\\"" + vid + "\\",\\"pid\\":\\"" + pid + "\\",\\"serial\\":\\"" + serial.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"") + "\\",\\"serialStable\\":" + (stable ? "true" : "false") + ",\\"speed\\":" + speed + ",\\"maxPacketSize\\":" + maxPacket + "}";
    } catch { return "{\\"error\\":\\"query-failed\\"}"; }
    finally { WinUsb_Free(winUsbHandle); CloseHandle(fileHandle); }
  }
}
"@
if (-not ("SkyCmsisWinUsb" -as [type])) { Add-Type -TypeDefinition $source -Language CSharp }
$results = New-Object System.Collections.ArrayList
$devices = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -match '^USB\\\\VID_[0-9A-Fa-f]{4}&PID_[0-9A-Fa-f]{4}&MI_[0-9A-Fa-f]{2}\\\\' })
foreach ($device in $devices) {
  $instanceId = [string]$device.InstanceId
  if ($instanceId -notmatch '^USB\\\\(VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})&MI_([0-9A-Fa-f]{2}))\\\\(.+)$') { continue }
  $vid = $Matches[2].ToUpper(); $pid = $Matches[3].ToUpper(); $mi = $Matches[4].ToUpper(); $suffix = $Matches[5]
  $allowed = $false
  foreach ($pair in @($filter.vidPidWhitelist)) {
    if ($vid -eq [string]$pair.vendorId -and $pid -eq [string]$pair.productId) { $allowed = $true }
  }
  if (-not $allowed) { continue }
  if (@($filter.interfaceNumbers) -notcontains $mi) { continue }
  $path = "\\\\?\\usb#vid_" + $vid.ToLower() + "&pid_" + $pid.ToLower() + "&mi_" + $mi.ToLower() + "#" + $suffix + "#{" + [string]$filter.interfaceGuid + "}"
  $queried = [SkyCmsisWinUsb]::Query($path)
  $q = ConvertFrom-Json $queried
  $entry = [ordered]@{
    path = $path
    vid = $vid
    pid = $pid
    mi = $mi
    serial = if ($q.ok -eq $true) { [string]$q.serial } else { "" }
    serialSource = if ($q.ok -eq $true) { "usb-device-descriptor" } else { $null }
    serialStable = if ($q.ok -eq $true) { [bool]$q.serialStable } else { $false }
    speed = if ($q.ok -eq $true) { [int]$q.speed } else { 0 }
    maxPacketSize = if ($q.ok -eq $true) { [int]$q.maxPacketSize } else { 0 }
  }
  if ($q.ok -ne $true) {
    $entry['error'] = [string]$q.error
    if ($null -ne $q.diagnostics) { $entry['diagnostics'] = $q.diagnostics }
  }
  [void]$results.Add($entry)
}
ConvertTo-Json -InputObject @($results) -Depth 6 -Compress
`.trim();

const ENCODED_WINDOWS_CMSIS_SCRIPT = Buffer.from(WINDOWS_CMSIS_ENUMERATION_SCRIPT, 'utf16le').toString('base64');

export function resolveWindowsCmsisDapQueryTimeoutMs({ timeoutMs = undefined, env = process.env } = {}) {
  const fromEnv = env?.[WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_ENV];
  const candidate = timeoutMs ?? (fromEnv === undefined || fromEnv === null || fromEnv === ''
    ? WINDOWS_CMSIS_DAP_QUERY_TIMEOUT_DEFAULT_MS
    : fromEnv);
  const parsed = typeof candidate === 'number'
    ? candidate
    : (typeof candidate === 'string' && /^[1-9][0-9]*$/.test(candidate.trim()) ? Number(candidate.trim()) : null);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > MAX_TIMEOUT_MS) {
    throw new TypeError(`CMSIS-DAP v2 查询超时必须是 1..${MAX_TIMEOUT_MS} 的整数毫秒`);
  }
  return parsed;
}

/** 解析 PowerShell 脚本 stdout 的 JSON 观测数组；格式非法抛出结构化错误。 */
export function parseWindowsCmsisDapJson(stdout) {
  const text = typeof stdout === 'string' ? stdout.replace(/^\uFEFF/, '').trim() : '';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const error = new Error('CMSIS-DAP v2 Windows 枚举返回了无法解析的 JSON');
    error.code = 'probe/enumeration-invalid';
    error.reason = 'winusb-enumeration-output-invalid';
    throw error;
  }
  const list = Array.isArray(parsed) ? parsed : (isPlainObject(parsed) ? [parsed] : null);
  if (list === null || list.some((entry) => !isPlainObject(entry))) {
    const error = new Error('CMSIS-DAP v2 Windows 枚举返回了非对象数组');
    error.code = 'probe/enumeration-invalid';
    error.reason = 'winusb-enumeration-output-invalid';
    throw error;
  }
  return list;
}

function normalizeObservation(entry) {
  const path = textOf(entry.path) ?? textOf(entry.devicePath) ?? textOf(entry.deviceInterfacePath);
  const serial = typeof entry.serial === 'string' && entry.serial.trim() !== '' ? entry.serial.trim() : undefined;
  const candidate = {};
  if (path !== undefined) candidate.path = path;
  if (serial !== undefined) candidate.serial = serial;
  const vid = textOf(entry.vid) ?? textOf(entry.vendorId);
  const pid = textOf(entry.pid) ?? textOf(entry.productId);
  const mi = textOf(entry.mi) ?? textOf(entry.interfaceNumber);
  if (vid !== null) candidate.vid = vid.toUpperCase();
  if (pid !== null) candidate.pid = pid.toUpperCase();
  if (mi !== null) candidate.mi = mi.toUpperCase();
  candidate.serialSource = entry.serialSource === 'usb-device-descriptor'
    ? 'usb-device-descriptor'
    : (textOf(entry.serialSource) ?? null);
  candidate.serialStable = entry.serialStable === true;
  candidate.maxPacketSize = Number.isInteger(entry.maxPacketSize) ? entry.maxPacketSize : null;
  const readerError = textOf(entry.error);
  if (readerError !== null) {
    // 失败条目保留原数值字段形状（由 error/diagnostics 驱动 fail-closed），不再伪装稳定序列号证据。
    candidate.speed = Number.isInteger(entry.speed) ? entry.speed : null;
    candidate.error = CMSIS_DAP_V2_READER_ERRORS.includes(readerError) ? readerError : 'query-failed';
    const diagnostics = normalizeCmsisDapV2ReaderDiagnostics(entry.diagnostics);
    if (diagnostics !== null) candidate.diagnostics = diagnostics;
  } else {
    const decodedSpeed = Number.isInteger(entry.speed)
      ? decodeWinUsbDeviceSpeed({
        speedOk: true,
        speedLen: 1,
        speedBuffer: [entry.speed],
      })
      : null;
    candidate.speed = decodedSpeed !== null && decodedSpeed.ok ? decodedSpeed.speed : null;
  }
  return candidate;
}

/**
 * Windows WinUSB CMSIS-DAP v2 观测读取入口。`run` 可在测试中替换 PowerShell 执行边界。
 */
export async function readWindowsCmsisDapV2Devices({
  run = runExecFile,
  powershellPath = defaultPowerShellPath(),
  timeoutMs = undefined,
  env = process.env,
  profile = CMSIS_DAP_V2_PROBE_PROFILE,
  signal = undefined,
} = {}) {
  const budgetMs = resolveWindowsCmsisDapQueryTimeoutMs({ timeoutMs, env });
  const whitelist = probeProfileVidPidWhitelist(profile);
  const filter = {
    vidPidWhitelist: whitelist,
    interfaceNumbers: [...profile.interfaceNumbers],
    interfaceGuid: profile.interfaceGuids[0],
  };
  if (signal?.aborted === true) {
    const error = new Error('CMSIS-DAP v2 Windows 枚举已取消');
    error.code = 'probe/enumeration-failed';
    error.reason = 'winusb-enumeration-aborted';
    error.details = { reason: 'winusb-enumeration-aborted' };
    throw error;
  }
  let result;
  try {
    result = await run(
      powershellPath,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', ENCODED_WINDOWS_CMSIS_SCRIPT,
      ],
      {
        env: { ...process.env, SKYLIGHT_CMSIS_FILTER: JSON.stringify(filter) },
        encoding: 'utf8',
        timeout: budgetMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        ...(signal === undefined || signal === null ? {} : { signal }),
      },
    );
  } catch (error) {
    const aborted = signal?.aborted === true || error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
    const timedOut = !aborted && (error?.killed === true || error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM');
    const reason = aborted ? 'winusb-enumeration-aborted'
      : (timedOut ? 'winusb-enumeration-timeout' : 'winusb-enumeration-failed');
    const wrapped = new Error(timedOut
      ? `CMSIS-DAP v2 Windows 枚举超时（${budgetMs}ms）`
      : (aborted ? 'CMSIS-DAP v2 Windows 枚举已取消' : `CMSIS-DAP v2 Windows 枚举执行失败：${error?.message ?? error}`));
    wrapped.code = 'probe/enumeration-failed';
    wrapped.reason = reason;
    wrapped.details = {
      reason,
      ...(timedOut ? { timeoutMs: budgetMs } : {}),
      ...(aborted ? { aborted: true } : {}),
    };
    throw wrapped;
  }
  return parseWindowsCmsisDapJson(result?.stdout).map(normalizeObservation);
}

/**
 * 生产默认 CMSIS-DAP v2 provider：
 * - win32 默认使用真实 Windows WinUSB/PnP 读取器（可注入 `run` 在 OS 边界替换）；
 * - 非 win32 返回 null，保留 `winusb-enumeration-provider-missing` 结构化拒绝。
 */
export function createDefaultCmsisDapV2Provider({
  platform = process.platform,
  env = process.env,
  run = undefined,
  powershellPath = undefined,
  timeoutMs = undefined,
  profile = CMSIS_DAP_V2_PROBE_PROFILE,
} = {}) {
  const hasRunner = typeof run === 'function';
  if (platform !== 'win32' && !hasRunner) return null;
  const readerOptions = {
    env,
    profile,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(typeof run === 'function' ? { run } : {}),
    ...(typeof powershellPath === 'string' && powershellPath.trim() !== '' ? { powershellPath } : {}),
  };
  return createCmsisDapV2Provider({
    readDevices: (context) => readWindowsCmsisDapV2Devices({
      ...readerOptions,
      ...(context !== null && typeof context === 'object' && context.signal !== undefined
        ? { signal: context.signal }
        : {}),
    }),
  });
}
