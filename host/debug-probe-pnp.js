/**
 * Windows 复合设备探针解析：由串口接口 PnP 实例定位唯一 USB 复合父节点，
 * 从父节点实例读取真实序列号/MAC，并关联同父 MI_00（串口）+ MI_02（USB JTAG）。
 *
 * 背景（item 209）：Windows 下 Node SerialPort 对 ESP32-S3 USB JTAG/serial 复合设备
 * 返回的是 MI_00 接口的 PnP 实例片段（如 `7&1B84EADD&0&0000`），并非 MAC；真实
 * MAC 位于共同父节点 `USB\VID_303A&PID_1001\<MAC>`。本模块只做只读 PnP 查询与
 * 纯解析，不打开串口、不启动 OpenOCD；查询层可注入替身供离线回归。
 *
 * 约束：
 * - MAC 仍严格要求 `xx:xx:xx:xx:xx:xx`，不放宽也不从接口片段猜测；
 * - 父节点、接口、同父 MI_00/MI_02 任一不完整、不一致或存在多候选时返回结构化错误，
 *   不选第一台匹配、不生成可连接探针；
 * - 仅 Windows 枚举调用本模块；非 Windows 走原有 serialNumber 逻辑。
 */

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { canonicalPortPath } from './physical-port-lock.js';
import {
  ESP_USB_JTAG_VENDOR_ID,
  ESP_USB_JTAG_PRODUCT_ID,
  MAC_PATTERN,
} from './probe-registry.js';

export const WINDOWS_ESP32S3_VENDOR_ID = ESP_USB_JTAG_VENDOR_ID;
export const WINDOWS_ESP32S3_PRODUCT_ID = ESP_USB_JTAG_PRODUCT_ID;
export { MAC_PATTERN };
export const WINDOWS_PNP_IDENTITY_SOURCE = 'windows-pnp-composite-parent-mac';
export const WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS = 20_000;
export const WINDOWS_PNP_QUERY_TIMEOUT_ENV = 'SKYLIGHT_PNP_QUERY_TIMEOUT_MS';
// Node setTimeout 最大 delay 为 2^31-1 ms（溢出会回退为 1ms），预算不得超过该上限；
// 结构化配置错误码与执行期超时错误码区分，避免把配置错误误判为可重试查询超时。
export const WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS = 2_147_483_647;
export const WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE = 'pnp-timeout-config-invalid';
export const WINDOWS_PNP_QUERY_STAGE = 'windows-pnp-query';
export const WINDOWS_PNP_QUERY_STAGE_DESCRIPTION = 'Windows PowerShell Get-PnpDeviceProperty 只读属性查询（串口接口及复合父节点）';

const USB_INSTANCE_PATTERN = /^USB\\VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})(?:&MI_([0-9A-Fa-f]{2}))?\\([^\\]+)$/i;
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const upperOf = (value) => {
  const text = textOf(value);
  return text === null ? null : text.toUpperCase();
};

/** 解析 USB PnP 实例 ID：父节点（无 MI）或复合接口（带 MI）。 */
export function parseUsbInstanceId(value) {
  const raw = textOf(value);
  if (raw === null) return null;
  const match = USB_INSTANCE_PATTERN.exec(raw);
  if (match === null) return null;
  return {
    raw,
    vendorId: match[1].toUpperCase(),
    productId: match[2].toUpperCase(),
    mi: match[3] === undefined ? null : match[3].toUpperCase(),
    suffix: match[4],
    isInterface: match[3] !== undefined,
  };
}

function pnpQueryError(code, message, details = null) {
  const error = new Error(message);
  error.code = code;
  error.reason = code;
  if (isPlainObject(details)) {
    error.details = { ...details };
    if (typeof details.stage === 'string') error.stage = details.stage;
    if (typeof details.stageDescription === 'string') error.stageDescription = details.stageDescription;
    if (Number.isInteger(details.timeoutMs)) error.timeoutMs = details.timeoutMs;
    if (Number.isInteger(details.maxTimeoutMs)) error.maxTimeoutMs = details.maxTimeoutMs;
    if (typeof details.retryable === 'boolean') error.retryable = details.retryable;
  }
  return error;
}

function parsePositiveTimeoutMs(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 && value <= WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[1-9][0-9]*$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS ? parsed : null;
  }
  return null;
}

function pnpTimeoutConfigError(source) {
  const message = `Windows PnP 查询预算 ${source} 必须是 1..${WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS} 的正整数毫秒`;
  return pnpQueryError(WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE, message, {
    reason: WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE,
    source,
    maxTimeoutMs: WINDOWS_PNP_QUERY_MAX_TIMEOUT_MS,
    retryable: false,
  });
}

/** 解析 Windows PnP 查询预算：显式 timeoutMs 优先，其次环境变量，最后 20000ms 默认值。越界/非正整数直接报配置错误，不静默截断。 */
export function resolveWindowsPnpQueryTimeoutMs({ timeoutMs = undefined, env = process.env } = {}) {
  if (timeoutMs !== undefined && timeoutMs !== null) {
    const explicit = parsePositiveTimeoutMs(timeoutMs);
    if (explicit === null) throw pnpTimeoutConfigError('timeoutMs');
    return explicit;
  }
  const envValue = env?.[WINDOWS_PNP_QUERY_TIMEOUT_ENV];
  if (envValue === undefined || envValue === null) return WINDOWS_PNP_QUERY_DEFAULT_TIMEOUT_MS;
  const parsedEnv = parsePositiveTimeoutMs(envValue);
  if (parsedEnv === null) throw pnpTimeoutConfigError(WINDOWS_PNP_QUERY_TIMEOUT_ENV);
  return parsedEnv;
}

function windowsPnpTimeoutError(timeoutMs, { interfaceCount = 0, cause = null } = {}) {
  const details = {
    reason: 'pnp-query-timeout',
    stage: WINDOWS_PNP_QUERY_STAGE,
    stageDescription: WINDOWS_PNP_QUERY_STAGE_DESCRIPTION,
    timeoutMs,
    interfaceCount,
    retryable: true,
  };
  const error = pnpQueryError(
    'pnp-query-timeout',
    `Windows PnP 查询超时（${timeoutMs}ms）：阶段 ${WINDOWS_PNP_QUERY_STAGE}（${WINDOWS_PNP_QUERY_STAGE_DESCRIPTION}）未在预算内完成，可重试`,
    details,
  );
  if (cause !== null && cause !== undefined) error.cause = cause;
  return error;
}

function isTimeoutFailure(error) {
  if (error === null || typeof error !== 'object') return false;
  return error.timedOut === true
    || error.code === 'ETIMEDOUT'
    || error.name === 'TimeoutError'
    || (error.killed === true && (error.signal === 'SIGTERM' || error.signal === 'SIGKILL' || error.code === null || error.code === undefined));
}

/**
 * 给查询（含注入替身）套上统一预算。真实 execFile 还有自身 timeout 负责杀子进程；
 * 该计时器保证任意慢查询替身/未及时返回的实现都按同一结构化超时拒绝。
 */
function runWithPnpBudget(invoke, timeoutMs, timeoutDetails = {}) {
  let timer = null;
  let settled = false;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(windowsPnpTimeoutError(timeoutMs, timeoutDetails));
    }, timeoutMs);
    let pending;
    try {
      pending = Promise.resolve(invoke());
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function shortError(error) {
  const text = textOf(error?.message) ?? String(error ?? '');
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function structuredError(code, reason, message, {
  path = null,
  interfaceInstanceId = null,
  identityMacs = [],
  timeoutMs = null,
  stage = null,
  stageDescription = null,
  retryable = null,
} = {}) {
  const error = {
    code,
    reason,
    message,
    path,
    interfaceInstanceId,
  };
  if (Number.isInteger(timeoutMs)) error.timeoutMs = timeoutMs;
  if (typeof stage === 'string') error.stage = stage;
  if (typeof stageDescription === 'string') error.stageDescription = stageDescription;
  if (typeof retryable === 'boolean') error.retryable = retryable;
  // 内部归属线索（不可枚举）：仅当错误候选能从可信 PnP 父节点证据得到 MAC 且由调用方确认已授权时，
  // 服务层才保留定位明细；对外响应由服务层按项目作用域脱敏，直接序列化也不会带出该字段。
  if (Array.isArray(identityMacs) && identityMacs.length > 0) {
    Object.defineProperty(error, 'identityMacs', { value: [...identityMacs], enumerable: false });
  }
  return error;
}

/** Windows PnP 查询脚本。接口实例 ID 走环境变量 JSON，不拼进命令行；只读属性查询。 */
const WINDOWS_PNP_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$parsedIds = ConvertFrom-Json ([string]$env:SKYLIGHT_PNP_INTERFACES)
$ids = @()
if ($null -ne $parsedIds) {
  if ($parsedIds -is [System.Array]) { $ids = $parsedIds } else { $ids = @($parsedIds) }
}
$results = New-Object System.Collections.ArrayList
foreach ($id in $ids) {
  if ($id -is [System.Array]) { throw 'SKYLIGHT_PNP_INTERFACES requires scalar ids' }
  $idText = [string]$id
  $entry = [ordered]@{ instanceId = $idText; exists = $false }
  $props = @(Get-PnpDeviceProperty -InstanceId $idText -ErrorAction SilentlyContinue)
  if ($props.Count -eq 0) { [void]$results.Add($entry); continue }
  $map = @{}
  foreach ($p in $props) { $map[[string]$p.KeyName] = $p.Data }
  $parentId = [string]$map['DEVPKEY_Device_Parent']
  $entry.exists = $true
  $entry.reportedInstanceId = [string]$map['DEVPKEY_Device_InstanceId']
  $entry.parent = $parentId
  $entry.containerId = [string]$map['DEVPKEY_Device_ContainerId']
  $entry.busReportedDeviceDesc = [string]$map['DEVPKEY_Device_BusReportedDeviceDesc']
  $entry.hardwareIds = @($map['DEVPKEY_Device_HardwareIds'])
  $entry.locationInfo = [string]$map['DEVPKEY_Device_LocationInfo']
  if ($parentId -ne '') {
    $pprops = @(Get-PnpDeviceProperty -InstanceId $parentId -ErrorAction SilentlyContinue)
    if ($pprops.Count -gt 0) {
      $pmap = @{}
      foreach ($p in $pprops) { $pmap[[string]$p.KeyName] = $p.Data }
      $entry.parentInfo = [ordered]@{
        instanceId = [string]$pmap['DEVPKEY_Device_InstanceId']
        parent = [string]$pmap['DEVPKEY_Device_Parent']
        containerId = [string]$pmap['DEVPKEY_Device_ContainerId']
        busRelations = @($pmap['DEVPKEY_Device_BusRelations'] | ForEach-Object { [string]$_ })
        hardwareIds = @($pmap['DEVPKEY_Device_HardwareIds'])
        busReportedDeviceDesc = [string]$pmap['DEVPKEY_Device_BusReportedDeviceDesc']
      }
    }
  }
  [void]$results.Add($entry)
}
ConvertTo-Json -InputObject @($results) -Depth 8 -Compress
`.trim();

const ENCODED_WINDOWS_PNP_SCRIPT = Buffer.from(WINDOWS_PNP_SCRIPT, 'utf16le').toString('base64');

function defaultPowerShellPath() {
  const systemRoot = textOf(process.env.SystemRoot) ?? textOf(process.env.WINDIR);
  if (systemRoot === null) return 'powershell.exe';
  return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runExecFile(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error !== null) {
        if (error && typeof error === 'object') {
          error.stdout = stdout;
          error.stderr = stderr;
        }
        reject(error);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** 解析 PowerShell PnP 查询 stdout（单条也可能被包成对象）。 */
export function parseWindowsPnpJson(stdout) {
  const text = typeof stdout === 'string' ? stdout.replace(/^\uFEFF/, '').trim() : '';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw pnpQueryError('pnp-output-invalid', 'Windows PnP 查询返回了无法解析的 JSON');
  }
  const list = Array.isArray(parsed) ? parsed : (isPlainObject(parsed) ? [parsed] : null);
  if (list === null || list.some((entry) => !isPlainObject(entry))) {
    throw pnpQueryError('pnp-output-invalid', 'Windows PnP 查询返回了非对象数组');
  }
  return list;
}

/**
 * 生产 Windows PnP 查询：一次 PowerShell 进程批量查接口实例及其父节点属性。
 * `run` 可注入用于离线测试；`timeoutMs`/环境变量可覆盖默认 20000ms 预算；
 * 命令参数不经 shell，`windowsHide: true` 不开窗。
 */
export async function queryWindowsPnp(interfaceIds, {
  run = runExecFile,
  powershellPath = defaultPowerShellPath(),
  timeoutMs = undefined,
  env = process.env,
  maxBuffer = 1024 * 1024,
} = {}) {
  if (!Array.isArray(interfaceIds)) {
    throw pnpQueryError('pnp-input-invalid', 'Windows PnP 查询需要接口实例 ID 数组');
  }
  const ids = interfaceIds.map(textOf);
  if (ids.some((id) => id === null) || ids.length > 64) {
    throw pnpQueryError('pnp-input-invalid', 'Windows PnP 查询接口实例 ID 为空或数量超限');
  }
  const budgetMs = resolveWindowsPnpQueryTimeoutMs({ timeoutMs, env });
  if (ids.length === 0) return [];
  let result;
  try {
    result = await runWithPnpBudget(
      () => run(
        powershellPath,
        [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-EncodedCommand', ENCODED_WINDOWS_PNP_SCRIPT,
        ],
        {
          env: { ...process.env, SKYLIGHT_PNP_INTERFACES: JSON.stringify(ids) },
          encoding: 'utf8',
          timeout: budgetMs,
          maxBuffer,
          windowsHide: true,
        },
      ),
      budgetMs,
      { interfaceCount: ids.length },
    );
  } catch (error) {
    if (error?.code === WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE || error?.code === 'pnp-query-timeout') throw error;
    if (isTimeoutFailure(error)) {
      throw windowsPnpTimeoutError(budgetMs, { interfaceCount: ids.length, cause: error });
    }
    throw pnpQueryError('pnp-query-failed', `Windows PnP 查询失败：${shortError(error)}`);
  }
  return parseWindowsPnpJson(result?.stdout);
}

function resolveCompositeRecord(candidate, record, errors) {
  const { port, path, pnpId, parsed } = candidate;
  // 归属线索初始为空：父子关系矛盾或身份不完整时不得凭父 MAC 放行定位明细。
  let identityMacs = [];
  const fail = (code, reason, message) => {
    errors.push(structuredError(code, reason, message, { path, interfaceInstanceId: pnpId, identityMacs }));
    return null;
  };
  if (!isPlainObject(record)) return fail('probe-interface-missing', 'interface-not-present', 'Windows PnP 中找不到该串口接口实例');
  if (record.exists !== true) return fail('probe-interface-missing', 'interface-not-present', 'Windows PnP 报告串口接口当前不在线');
  const reportedId = textOf(record.reportedInstanceId) ?? textOf(record.instanceId);
  if (upperOf(reportedId) !== pnpId.toUpperCase() || upperOf(record.instanceId) !== pnpId.toUpperCase()) {
    return fail('probe-parent-mismatch', 'pnp-instance-mismatch', 'Windows PnP 返回的接口实例与串口枚举实例不一致');
  }
  const parentId = textOf(record.parent);
  if (parentId === null) return fail('probe-identity-incomplete', 'parent-missing', '接口实例缺少复合父节点属性');
  const parentInfo = isPlainObject(record.parentInfo) ? record.parentInfo : null;
  if (parentInfo === null) return fail('probe-identity-incomplete', 'parent-properties-missing', '无法读取复合父节点属性');
  const parentInstanceId = textOf(parentInfo.instanceId);
  if (upperOf(parentInstanceId) !== parentId.toUpperCase()) {
    return fail('probe-parent-mismatch', 'parent-instance-mismatch', '接口父节点与父节点属性不一致');
  }
  const parsedParent = parseUsbInstanceId(parentInstanceId);
  if (parsedParent === null || parsedParent.mi !== null
    || parsedParent.vendorId !== WINDOWS_ESP32S3_VENDOR_ID
    || parsedParent.productId !== WINDOWS_ESP32S3_PRODUCT_ID) {
    return fail('probe-parent-mismatch', 'parent-instance-invalid', '复合父节点不是 ESP32-S3 USB 设备');
  }
  if (!MAC_PATTERN.test(parsedParent.suffix)) {
    return fail('probe-identity-incomplete', 'parent-serial-not-mac', '复合父节点序列号不是合法的 MAC 格式');
  }
  const container = upperOf(record.containerId);
  const parentContainer = upperOf(parentInfo.containerId);
  if (container !== null && parentContainer !== null && container !== parentContainer) {
    return fail('probe-parent-mismatch', 'container-id-mismatch', '接口与复合父节点的容器 ID 不一致');
  }
  if (!Array.isArray(parentInfo.busRelations)) {
    return fail('probe-identity-incomplete', 'parent-bus-relations-missing', '复合父节点缺少同父接口列表');
  }
  const relations = parentInfo.busRelations.map(textOf).filter((value) => value !== null);
  const matchingRelations = relations.filter((value) => value.toUpperCase() === pnpId.toUpperCase());
  if (matchingRelations.length === 0) {
    return fail('probe-parent-mismatch', 'interface-not-in-parent-bus-relations', '串口接口不在该复合父节点的同父接口列表里');
  }
  if (matchingRelations.length > 1) {
    return fail('probe-ambiguous', 'duplicate-interface-in-bus-relations', '复合父节点同父接口列表中串口接口重复');
  }
  const siblingInterfaces = [];
  for (const relation of relations) {
    const parsedRelation = parseUsbInstanceId(relation);
    if (parsedRelation === null || !parsedRelation.isInterface
      || parsedRelation.vendorId !== WINDOWS_ESP32S3_VENDOR_ID
      || parsedRelation.productId !== WINDOWS_ESP32S3_PRODUCT_ID) {
      return fail('probe-parent-mismatch', 'bus-relation-invalid', '复合父节点含无法解析或不同 VID/PID 的同父接口');
    }
    siblingInterfaces.push(parsedRelation);
  }
  const serialInterfaces = siblingInterfaces.filter((entry) => entry.mi === '00');
  const jtagInterfaces = siblingInterfaces.filter((entry) => entry.mi === '02');
  if (serialInterfaces.length === 0) {
    return fail('probe-interface-missing', 'serial-interface-missing', '复合父节点下缺少 MI_00 串口接口');
  }
  if (serialInterfaces.length > 1) {
    return fail('probe-ambiguous', 'multiple-serial-interfaces', '复合父节点下存在多个 MI_00 串口接口');
  }
  if (serialInterfaces[0].raw.toUpperCase() !== pnpId.toUpperCase()) {
    return fail('probe-parent-mismatch', 'serial-interface-mismatch', '同父 MI_00 接口与串口枚举接口不一致');
  }
  // 只有串口接口经父节点同父列表确认确实归属该复合父节点后，才把父 MAC 交给服务层
  // 做项目授权判断；换板/父子归属矛盾等错误不得凭当前父设备获授权而回显旧接口定位。
  identityMacs = [parsedParent.suffix.toUpperCase()];
  if (jtagInterfaces.length === 0) {
    return fail('probe-interface-missing', 'jtag-interface-missing', '复合父节点下缺少 MI_02 USB JTAG 接口');
  }
  if (jtagInterfaces.length > 1) {
    return fail('probe-ambiguous', 'multiple-jtag-interfaces', '复合父节点下存在多个 MI_02 USB JTAG 接口');
  }
  const mac = parsedParent.suffix.toUpperCase();
  return {
    port,
    path,
    mac,
    identitySource: WINDOWS_PNP_IDENTITY_SOURCE,
    composite: {
      parentInstanceId: parentInstanceId.toUpperCase(),
      serialInterfaceId: pnpId.toUpperCase(),
      jtagInterfaceId: jtagInterfaces[0].raw.toUpperCase(),
      // 分别保留 MI_00 接口与复合父节点各自的容器证据，不得用父值掩盖接口值缺失。
      containerId: textOf(record.containerId),
      parentContainerId: textOf(parentInfo.containerId),
      parentHubPnpId: textOf(parentInfo.parent),
    },
  };
}

function parentMacOfInstance(value) {
  const parsed = parseUsbInstanceId(value);
  if (parsed === null || parsed.isInterface
    || parsed.vendorId !== WINDOWS_ESP32S3_VENDOR_ID
    || parsed.productId !== WINDOWS_ESP32S3_PRODUCT_ID) return null;
  return MAC_PATTERN.test(parsed.suffix) ? parsed.suffix.toUpperCase() : null;
}

function addRecordIdentityEvidence(item, record) {
  if (!isPlainObject(record)) return;
  for (const value of [record.parent, record.parentInfo?.instanceId, record.instanceId]) {
    const mac = parentMacOfInstance(value);
    if (mac !== null) item.macs.add(mac);
  }
}

/**
 * Windows 探针解析计划。
 *
 * - Windows 下 ESP32-S3 探针必须带可信的 MI_00 接口级 PnP 身份；即使 `serialNumber`
 *   恰为合法 MAC，也不跳过父节点与同父 MI_00/MI_02 核验；
 * - 复合设备必须经 PnP 解析唯一父节点，父序列号严格匹配 MAC 格式，并确认同父
 *   MI_00/MI_02 唯一；
 * - 任一身份不完整/歧义/父节点不一致/接口缺失只记结构化错误，不产出探针；
 * - 路径与身份冲突证据在过滤不完整候选之前保留：任一候选（含解析失败的候选）与已解析
 *   候选同路径或同 MAC 时，拒绝受影响目标；独立无冲突设备仍可解析。
 *
 * @param {{ ports?: Array<object>, queryPnp?: Function | null, queryTimeoutMs?: number, env?: object }} options
 * @returns {Promise<{ resolved: Array<object>, errors: Array<object>, unrecognized: number, failed: boolean }>}
 */
export async function resolveWindowsProbePlan({
  ports,
  queryPnp = null,
  queryTimeoutMs = undefined,
  env = process.env,
} = {}) {
  const candidates = (Array.isArray(ports) ? ports : []).filter((port) => isPlainObject(port)
    && String(port.vendorId).toUpperCase() === WINDOWS_ESP32S3_VENDOR_ID
    && String(port.productId) === WINDOWS_ESP32S3_PRODUCT_ID
    && textOf(port.path) !== null);
  const errors = [];
  const prepared = [];
  const compositeCandidates = [];

  for (const port of candidates) {
    const path = textOf(port.path);
    const serialNumber = textOf(port.serialNumber);
    const pnpId = textOf(port.pnpId);
    const item = { port, path, pnpId, parsed: null, macs: new Set() };
    if (serialNumber !== null && MAC_PATTERN.test(serialNumber)) {
      item.macs.add(serialNumber.toUpperCase());
    }
    prepared.push(item);
    if (pnpId === null) {
      errors.push(structuredError(
        'probe-identity-incomplete',
        'pnp-interface-id-missing',
        'Windows 复合设备缺少 PnP 接口实例，无法确认探针身份',
        { path, interfaceInstanceId: null },
      ));
      continue;
    }
    const parsed = parseUsbInstanceId(pnpId);
    item.parsed = parsed;
    if (parsed !== null && MAC_PATTERN.test(parsed.suffix)) {
      item.macs.add(parsed.suffix.toUpperCase());
    }
    if (parsed === null || parsed.vendorId !== WINDOWS_ESP32S3_VENDOR_ID || parsed.productId !== WINDOWS_ESP32S3_PRODUCT_ID) {
      errors.push(structuredError(
        'probe-identity-incomplete',
        'pnp-interface-invalid',
        'Windows PnP 接口实例格式无效或与 VID/PID 不一致',
        { path, interfaceInstanceId: pnpId },
      ));
      continue;
    }
    if (!parsed.isInterface) {
      errors.push(structuredError(
        'probe-identity-incomplete',
        'pnp-interface-id-missing',
        'Windows 探针缺少接口级 PnP 实例，不能以序列号 MAC 跳过同父核验',
        { path, interfaceInstanceId: pnpId },
      ));
      continue;
    }
    if (parsed.mi !== '00') {
      errors.push(structuredError(
        'probe-interface-missing',
        'serial-interface-not-mi00',
        '串口枚举项指向的接口不是 MI_00',
        { path, interfaceInstanceId: pnpId },
      ));
      continue;
    }
    if (serialNumber !== null && serialNumber.toUpperCase() !== parsed.suffix.toUpperCase()) {
      errors.push(structuredError(
        'probe-parent-mismatch',
        'interface-serial-fragment-mismatch',
        '串口枚举的序列号片段与接口 PnP 实例不一致',
        { path, interfaceInstanceId: pnpId },
      ));
      continue;
    }
    compositeCandidates.push(item);
  }

  const compositeResolved = [];
  let queryFailed = false;
  if (compositeCandidates.length > 0) {
    const ids = [...new Set(compositeCandidates.map((candidate) => candidate.pnpId))];
    let queryBudgetMs;
    try {
      queryBudgetMs = resolveWindowsPnpQueryTimeoutMs({ timeoutMs: queryTimeoutMs, env });
    } catch (error) {
      if (error?.code !== WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE) throw error;
      const reason = WINDOWS_PNP_QUERY_CONFIG_ERROR_CODE;
      const message = textOf(error?.message) ?? 'Windows PnP 查询预算配置无效';
      for (const candidate of compositeCandidates) {
        errors.push(structuredError('probe-pnp-query-failed', reason, message, {
          path: candidate.path,
          interfaceInstanceId: candidate.pnpId,
          retryable: false,
        }));
      }
      return { resolved: [], errors, unrecognized: candidates.length - compositeCandidates.length, failed: true };
    }
    let rawRecords = null;
    try {
      const query = typeof queryPnp === 'function' ? queryPnp : queryWindowsPnp;
      rawRecords = await runWithPnpBudget(
        () => query(ids, { timeoutMs: queryBudgetMs }),
        queryBudgetMs,
        { interfaceCount: ids.length },
      );
    } catch (error) {
      queryFailed = true;
      const reason = textOf(error?.code) ?? 'pnp-query-failed';
      const errorDetails = isPlainObject(error?.details) ? error.details : {};
      const timeoutMs = Number.isInteger(error?.timeoutMs)
        ? error.timeoutMs
        : (Number.isInteger(errorDetails.timeoutMs) ? errorDetails.timeoutMs : null);
      const stage = textOf(error?.stage) ?? textOf(errorDetails.stage);
      const stageDescription = textOf(error?.stageDescription) ?? textOf(errorDetails.stageDescription);
      const retryable = reason === 'pnp-query-timeout'
        ? error?.retryable !== false
        : (error?.retryable === true || errorDetails.retryable === true);
      const message = reason === 'pnp-query-timeout' && textOf(error?.message) !== null
        ? textOf(error.message)
        : `Windows PnP 查询失败：${shortError(error)}`;
      for (const candidate of compositeCandidates) {
        errors.push(structuredError('probe-pnp-query-failed', reason, message, {
          path: candidate.path,
          interfaceInstanceId: candidate.pnpId,
          timeoutMs,
          stage,
          stageDescription,
          retryable: retryable ? true : null,
        }));
      }
    }
    if (!queryFailed) {
      const records = Array.isArray(rawRecords)
        ? rawRecords
        : (isPlainObject(rawRecords) && Array.isArray(rawRecords.interfaces) ? rawRecords.interfaces : null);
      if (records === null || records.some((record) => !isPlainObject(record))) {
        queryFailed = true;
        for (const candidate of compositeCandidates) {
          errors.push(structuredError(
            'probe-pnp-query-failed',
            'pnp-query-invalid-response',
            'Windows PnP 查询返回结构无效',
            { path: candidate.path, interfaceInstanceId: candidate.pnpId },
          ));
        }
      } else {
        const recordsById = new Map();
        const duplicateRecordIds = new Set();
        for (const record of records) {
          const instanceId = textOf(record.instanceId);
          if (instanceId === null) continue;
          const key = instanceId.toUpperCase();
          const list = recordsById.get(key);
          if (list === undefined) recordsById.set(key, [record]);
          else {
            duplicateRecordIds.add(key);
            list.push(record);
          }
        }
        for (const candidate of compositeCandidates) {
          const recordsForId = recordsById.get(candidate.pnpId.toUpperCase()) ?? [];
          for (const record of recordsForId) addRecordIdentityEvidence(candidate, record);
        }
        const portCounts = new Map();
        for (const candidate of compositeCandidates) {
          const key = candidate.pnpId.toUpperCase();
          portCounts.set(key, (portCounts.get(key) ?? 0) + 1);
        }
        for (const candidate of compositeCandidates) {
          const key = candidate.pnpId.toUpperCase();
          if (portCounts.get(key) > 1) {
            errors.push(structuredError(
              'probe-ambiguous',
              'duplicate-interface-port',
              '多个串口枚举项指向同一 PnP 接口实例',
              { path: candidate.path, interfaceInstanceId: candidate.pnpId },
            ));
            continue;
          }
          if (duplicateRecordIds.has(key)) {
            errors.push(structuredError(
              'probe-ambiguous',
              'multiple-pnp-records',
              'Windows PnP 对同一接口实例返回多个父节点记录',
              { path: candidate.path, interfaceInstanceId: candidate.pnpId },
            ));
            continue;
          }
          const outcome = resolveCompositeRecord(candidate, recordsById.get(key)?.[0] ?? null, errors);
          if (outcome !== null) compositeResolved.push({ item: candidate, entry: outcome });
        }
      }
    }
  }

  const pathCounts = new Map();
  for (const item of prepared) {
    const pathKey = canonicalPortPath(item.path);
    if (pathKey === null) continue;
    pathCounts.set(pathKey, (pathCounts.get(pathKey) ?? 0) + 1);
  }
  const macCounts = new Map();
  for (const item of prepared) {
    for (const mac of item.macs) {
      macCounts.set(mac, (macCounts.get(mac) ?? 0) + 1);
    }
  }
  const resolved = [];
  for (const { item, entry } of compositeResolved) {
    const pathKey = canonicalPortPath(entry.path);
    const duplicatePath = pathKey !== null && (pathCounts.get(pathKey) ?? 0) > 1;
    const duplicateMac = item.macs.has(entry.mac)
      ? (macCounts.get(entry.mac) ?? 0) > 1
      : [...item.macs].some((mac) => (macCounts.get(mac) ?? 0) > 1);
    if (duplicatePath || duplicateMac) {
      errors.push(structuredError(
        'probe-ambiguous',
        duplicatePath ? 'duplicate-port-path' : 'duplicate-mac-identity',
        '同一探针路径或 MAC 匹配到多个候选，拒绝猜测目标',
        { path: entry.path, interfaceInstanceId: textOf(entry.port.pnpId) },
      ));
      continue;
    }
    resolved.push(entry);
  }
  return {
    resolved,
    errors,
    unrecognized: candidates.length - resolved.length,
    failed: queryFailed && resolved.length === 0,
  };
}
