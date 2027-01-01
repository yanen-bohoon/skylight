/**
 * 真实 OpenOCD 适配器（五工具共享；Phase A 只接假工具，不接板）。
 *
 * v1.3 起旧 D4 壳入口的 `probe`/`status` 专用方法已删除；五工具只经 `open`/`state`/
 * `capture`/`live-read`/`halt`/`resume`/`step`/`reset`/断点/观察点这些共享方法调用。
 *
 * 这一层只做"进程 + 本机 Tcl 控制口"的 I/O 边界，不解释设备模型：
 * - 参数用数组传给 `spawn`，不经 shell 拼接；`gdb_port`/`telnet_port` 显式 disabled，
 *   `tcl_port 0` 由 OpenOCD 自动挑端口，实际端口只从日志里解析（0 不等于禁用）；
 * - 只连 `127.0.0.1`；Tcl 命令以 0x1A 分帧，响应也以 0x1A 结束；
 * - 命令串行（内部队列），一条在途响应；超时/取消/畸形/超长响应立即废弃整条连接
 *   并回收自己 spawn 的进程树，绝不让晚到帧落到下一条命令；
 * - 只回收自己拥有的进程：Windows 用 Job Object（KILL_ON_JOB_CLOSE）覆盖父进程先退后
 *   脱离的孙进程，配合 `taskkill /PID <pid> /T /F` 兜底；POSIX 用独立进程组；
 * - 输出有界（复用 F3 的 `createBoundedText`，64 KiB 响应上限 / 256 KiB 尾巴）。
 *
 * 错误只映射到既有 `device/*` / `session/*`；未知方法用 `session/validation-failed`。
 * 这里不 import 服务、不碰 UI、不写日志、不枚举 USB。
 *
 * L1：外部世界适配器；只 import L0 与既有的有界文本工具。
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { dirname, resolve } from 'node:path';
import { createProcessTreeTracker } from './debug-process-tree.js';
import { createBoundedText } from './flash-tool.js';
import {
  formatOffsetHex,
  parseOffsetValue,
  parseSizeValue,
} from './firmware-image.js';
import {
  cancelledResult,
  deadlineExceededResult,
  failure,
} from './operation-result.js';
import { memoryRangeProblem } from './debug-tools-contract.js';
import {
  ARM_CORTEX_M33_FAULT_REGISTER_NAMES,
  ARM_CORTEX_M4_FAULT_REGISTER_NAMES,
  ESP32S3_FAULT_REGISTER_NAMES,
  STM32U5A5_CHIP_IDENTITY,
  STM32U5A5_DEV_ID,
  STM32U5A5_DEV_ID_HEX,
  STM32U5A5_FLASH_OPTR_REGISTER,
  STM32U5A5_MEMORY_REGIONS,
  STM32U5A5_UID_REGISTER,
  STM32U5A5_UID_WIDTH,
  TARGET_PROFILE_ARM_CORTEX_M,
  TARGET_PROFILE_ESP32S3,
  TARGET_PROFILE_STM32U5A5,
  createDefaultTargetProfileRegistry,
  rdpLevelFromFlashOptr,
  resolveStm32U5AccessPolicyAliases,
  validateStm32U5A5AccessPolicy,
} from './target-profile-registry.js';
import {
  CMSIS_DAP_V2_OPENOCD_INTERFACE_CONFIG,
  CMSIS_DAP_V2_PROBE_PROFILE,
  ESP32S3_PROBE_PROFILE,
  probeTargetCompatibilityProblem,
} from './probe-registry.js';
import {
  deriveStm32U5SecurityFromEvidence,
  STM32U5_SECURITY_EVIDENCE_SOURCE,
} from './stm32u5-security-evidence.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const DEBUG_OPENOCD_SOURCE = 'openocd';
export const DEBUG_OPENOCD_BOARD_CONFIG = 'board/esp32s3-builtin.cfg';
export const DEBUG_OPENOCD_CPU0 = 'esp32s3.cpu0';
export const DEBUG_OPENOCD_ESP32_TARGET_CHIP = 'esp32s3';
export const DEBUG_OPENOCD_METHODS = Object.freeze([
  'open', 'state', 'capture', 'live-read', 'halt', 'resume',
  'step', 'reset', 'breakpoint-set', 'breakpoint-remove', 'watchpoint-set', 'watchpoint-remove',
  'flash-program', 'flash-erase',
]);
export const DEBUG_OPENOCD_EXPECTED_VERSION = 'v0.12.0-esp32-20240318';
export const DEBUG_OPENOCD_STM32U5_TARGET_CONFIG = 'target/stm32u5x.cfg';
export const DEBUG_OPENOCD_STM32U5_TARGET_NAME = 'stm32u5x.cpu';
export const DEBUG_OPENOCD_STM32U5_TARGET_CHIP = 'stm32u5a5';
export const DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER = '0xe0044000';
export const DEBUG_OPENOCD_STM32U5_CHIP_ID_MASK = 0xfff;
export const DEBUG_OPENOCD_STM32U5_CHIP_ID_IDS = Object.freeze({
  [STM32U5A5_DEV_ID_HEX]: TARGET_PROFILE_STM32U5A5,
});
export const DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY = Object.freeze({
  source: STM32U5A5_CHIP_IDENTITY.source,
  register: DEBUG_OPENOCD_STM32U5_CHIP_ID_REGISTER,
  width: STM32U5A5_CHIP_IDENTITY.width,
  mask: STM32U5A5_CHIP_IDENTITY.mask,
  maskValue: STM32U5A5_CHIP_IDENTITY.maskValue,
  ids: Object.freeze({ ...STM32U5A5_CHIP_IDENTITY.ids }),
});
export const DEBUG_OPENOCD_FRAME = '\x1a';
export const DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES = 64 * 1024;
export const DEBUG_OPENOCD_OUTPUT_TAIL_CHARS = 256 * 1024;
export const DEBUG_OPENOCD_STARTUP_TIMEOUT_MS = 15_000;
export const DEBUG_OPENOCD_COMMAND_TIMEOUT_MS = 5_000;
export const DEBUG_OPENOCD_CONNECT_TIMEOUT_MS = 3_000;
/** 连接期日志（Target halted / Reset cause）在 targets 回包后可能晚到；有界 settle 窗口。 */
export const DEBUG_OPENOCD_CONNECTION_LOG_SETTLE_MS = 500;
export const DEBUG_OPENOCD_CLOSE_GRACE_MS = 1_000;
export const DEBUG_OPENOCD_KILL_WAIT_MS = 1_500;
export const DEBUG_OPENOCD_FLASH_TIMEOUT_MS = 120_000;
export const DEBUG_OPENOCD_FLASH_PATH_MAX_CHARS = 4096;
export const DEBUG_OPENOCD_PROFILE_ESP32_JTAG = 'esp32-jtag';
export const DEBUG_OPENOCD_PROFILE_SWD = 'swd';
export const DEBUG_OPENOCD_SWD_TRANSPORT = 'swd';
export const DEBUG_OPENOCD_SWD_INTERFACE_CONFIG = 'interface/cmsis-dap.cfg';
export const DEBUG_OPENOCD_SWD_TARGET_CONFIG = 'target/stm32f4x.cfg';
export const DEBUG_OPENOCD_SWD_TARGET_NAME = 'stm32f4x.cpu';
export const DEBUG_OPENOCD_SWD_TARGET_CHIP = 'stm32f4x';
export const DEBUG_OPENOCD_SWD_CHIP_ID_REGISTER = '0xe0042000';
export const DEBUG_OPENOCD_SWD_CHIP_ID_MASK = 0xfff;
// STM32F4 DBGMCU_IDCODE DEV_ID (bits 11:0) set from OpenOCD stm32f2x.c
// (v0.12.0-esp32-20240318); STM32F2/F7 IDs (0x411/0x449/0x451/0x452) are excluded
// because this profile identifies its target as stm32f4x.
export const DEBUG_OPENOCD_SWD_CHIP_ID_IDS = Object.freeze({
  '0x413': 'stm32f4x',
  '0x419': 'stm32f4x',
  '0x434': 'stm32f4x',
  '0x423': 'stm32f4x',
  '0x421': 'stm32f4x',
  '0x431': 'stm32f4x',
  '0x433': 'stm32f4x',
  '0x441': 'stm32f4x',
  '0x458': 'stm32f4x',
  '0x463': 'stm32f4x',
});
export const DEBUG_OPENOCD_SWD_CHIP_IDENTITY = Object.freeze({
  source: 'memory-register',
  register: DEBUG_OPENOCD_SWD_CHIP_ID_REGISTER,
  width: 32,
  mask: '0xfff',
  maskValue: DEBUG_OPENOCD_SWD_CHIP_ID_MASK,
  ids: DEBUG_OPENOCD_SWD_CHIP_ID_IDS,
});

export const DEBUG_OPENOCD_FAULT_SNAPSHOT_STATUSES = Object.freeze(['verified', 'unverified', 'unsupported']);
/**
 * fault 快照只通过通用 `reg <name>` 读取原始寄存器值。假进程测试只证明 Host↔OpenOCD
 * 软件接口，不代表真实固定版本 OpenOCD 与目标硬件已支持完整故障诊断；因此在没有真实
 * 版本/硬件证据前，矩阵中允许的版本一律标记为 unverified，未列出或未观测到的版本/目标
 * 一律为 unsupported。
 */
export const DEBUG_OPENOCD_FAULT_SNAPSHOT_NOTE = 'generic reg reads and fake-process tests prove the Host software interface only; real fixed OpenOCD version and hardware fault diagnostics remain unverified';

function faultSnapshotCapability(targetChip, registers, versions) {
  return Object.freeze({
    targetChip,
    transport: 'generic-reg',
    registers: Object.freeze([...registers]),
    versions: Object.freeze({ ...versions }),
    note: DEBUG_OPENOCD_FAULT_SNAPSHOT_NOTE,
  });
}

export const DEBUG_OPENOCD_CAPABILITY_MATRIX = Object.freeze({
  [DEBUG_OPENOCD_PROFILE_ESP32_JTAG]: Object.freeze({
    profile: DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
    transport: 'jtag',
    targets: Object.freeze({
      [TARGET_PROFILE_ESP32S3]: Object.freeze({
        targetChip: TARGET_PROFILE_ESP32S3,
        targetConfig: 'board/esp32s3-builtin.cfg',
        allowedVersions: Object.freeze([DEBUG_OPENOCD_EXPECTED_VERSION]),
        faultSnapshot: faultSnapshotCapability(TARGET_PROFILE_ESP32S3, ESP32S3_FAULT_REGISTER_NAMES, {
          [DEBUG_OPENOCD_EXPECTED_VERSION]: 'unverified',
        }),
      }),
    }),
  }),
  [DEBUG_OPENOCD_PROFILE_SWD]: Object.freeze({
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    transport: DEBUG_OPENOCD_SWD_TRANSPORT,
    targets: Object.freeze({
      stm32f4x: Object.freeze({
        targetChip: 'stm32f4x',
        targetConfig: DEBUG_OPENOCD_SWD_TARGET_CONFIG,
        allowedVersions: Object.freeze([DEBUG_OPENOCD_EXPECTED_VERSION]),
        faultSnapshot: faultSnapshotCapability('stm32f4x', ARM_CORTEX_M4_FAULT_REGISTER_NAMES, {
          [DEBUG_OPENOCD_EXPECTED_VERSION]: 'unverified',
        }),
      }),
      [TARGET_PROFILE_STM32U5A5]: Object.freeze({
        targetChip: TARGET_PROFILE_STM32U5A5,
        targetConfig: DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
        allowedVersions: Object.freeze([
          DEBUG_OPENOCD_EXPECTED_VERSION,
          'v0.12.0',
          '0.12.0-7',
          'v0.12.0-7',
        ]),
        faultSnapshot: faultSnapshotCapability(TARGET_PROFILE_STM32U5A5, ARM_CORTEX_M33_FAULT_REGISTER_NAMES, {
          [DEBUG_OPENOCD_EXPECTED_VERSION]: 'unverified',
          'v0.12.0': 'unverified',
          '0.12.0-7': 'unverified',
          'v0.12.0-7': 'unverified',
        }),
      }),
    }),
  }),
});
export const DEBUG_OPENOCD_VERSION_MATRIX = DEBUG_OPENOCD_CAPABILITY_MATRIX;
export const DEBUG_OPENOCD_BACKEND_VERSION_MATRIX = DEBUG_OPENOCD_CAPABILITY_MATRIX;

function parseHexWord(value, label) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new TypeError(`${label} must be a 32-bit unsigned integer`);
    }
    return value >>> 0;
  }
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,8}$/.test(value.trim())) {
    throw new TypeError(`${label} must be a 0x-prefixed 32-bit hex string or integer`);
  }
  return Number.parseInt(value.trim().slice(2), 16) >>> 0;
}

const canonicalHexId = (value) => `0x${(value >>> 0).toString(16)}`;
const canonicalHexWord = (value) => `0x${(value >>> 0).toString(16).padStart(8, '0')}`;

/**
 * 解析并校验 SWD 目标的硬件芯片标识描述；默认仅对 stm32f4x 提供 DBGMCU_IDCODE
 * 期望表，其它自定义目标必须显式给出可核验的 register/mask/ids 映射。
 */
export function resolveOpenOcdChipIdentity({
  chipIdentity = null,
  profile = DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  targetChip = null,
} = {}) {
  if (profile !== DEBUG_OPENOCD_PROFILE_SWD) return null;
  if (chipIdentity === null || chipIdentity === undefined) {
    const chip = typeof targetChip === 'string' ? targetChip.trim().toLowerCase() : null;
    if (chip === DEBUG_OPENOCD_SWD_TARGET_CHIP) return DEBUG_OPENOCD_SWD_CHIP_IDENTITY;
    if (chip === TARGET_PROFILE_STM32U5A5) {
      return DEBUG_OPENOCD_STM32U5_CHIP_IDENTITY;
    }
    return null;
  }
  if (typeof chipIdentity !== 'object' || Array.isArray(chipIdentity)) {
    throw new TypeError('OpenOCD SWD chipIdentity must be an object or null');
  }
  const registerValue = parseHexWord(chipIdentity.register, 'OpenOCD SWD chipIdentity.register');
  const maskValue = parseHexWord(chipIdentity.mask ?? '0xffffffff', 'OpenOCD SWD chipIdentity.mask');
  if (maskValue === 0) throw new TypeError('OpenOCD SWD chipIdentity.mask must be non-zero');
  if (chipIdentity.ids === null || typeof chipIdentity.ids !== 'object' || Array.isArray(chipIdentity.ids)) {
    throw new TypeError('OpenOCD SWD chipIdentity.ids must map hardware device IDs to chip names');
  }
  const entries = Object.entries(chipIdentity.ids);
  if (entries.length === 0) {
    throw new TypeError('OpenOCD SWD chipIdentity.ids must not be empty');
  }
  const ids = {};
  for (const [rawId, rawChip] of entries) {
    if (typeof rawChip !== 'string' || rawChip.trim() === '') {
      throw new TypeError('OpenOCD SWD chipIdentity.ids values must be non-empty chip names');
    }
    const idValue = parseHexWord(rawId, `OpenOCD SWD chipIdentity.ids key ${rawId}`);
    const key = canonicalHexId(idValue);
    if (Object.hasOwn(ids, key)) {
      throw new TypeError(`OpenOCD SWD chipIdentity.ids duplicates hardware ID ${key}`);
    }
    ids[key] = rawChip.trim();
  }
  return Object.freeze({
    source: 'memory-register',
    register: canonicalHexWord(registerValue),
    width: 32,
    mask: canonicalHexId(maskValue),
    maskValue,
    ids: Object.freeze(ids),
  });
}

const DEFAULT_TARGET_PROFILES = createDefaultTargetProfileRegistry();

const OPENOCD_SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;
const OPENOCD_SAFE_CONFIG_PATH = /^[A-Za-z0-9._/-]{1,256}$/;

function assertNoControl(value, label) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x1a || code < 0x20 || code === 0x7f) {
      throw new TypeError(`${label} must not contain control characters`);
    }
  }
  return value;
}

function openOcdText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  const text = value.trim();
  assertNoControl(text, label);
  return text;
}

function openOcdToken(value, label) {
  const text = openOcdText(value, label);
  if (!OPENOCD_SAFE_TOKEN.test(text)) {
    throw new TypeError(`${label} must match ${OPENOCD_SAFE_TOKEN}`);
  }
  return text;
}

function openOcdConfigPath(value, label) {
  const text = openOcdText(value, label);
  if (!OPENOCD_SAFE_CONFIG_PATH.test(text) || text.startsWith('/') || text.split('/').includes('..')) {
    throw new TypeError(`${label} must be a safe relative OpenOCD config path`);
  }
  return text;
}

function openOcdBindingError(code, reason, message, details = {}) {
  const error = new TypeError(message);
  error.code = code;
  error.reason = reason;
  error.details = { ...details, reason };
  return error;
}

function targetProfileOfOption(options = {}) {
  const legacyTarget = isPlainObject(options.target) && typeof options.target.profileRef === 'string'
    ? options.target
    : null;
  const raw = options.targetProfile ?? options.targetProfileRef ?? legacyTarget ?? null;
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const ref = raw.trim();
    if (ref === '') throw openOcdBindingError('target/invalid-profile', 'invalid-profile', 'targetProfileRef must be non-empty');
    const profile = DEFAULT_TARGET_PROFILES.get(ref);
    if (profile === null || profile === undefined) {
      throw openOcdBindingError('target/unsupported-profile', 'unknown-profile',
        `unsupported target profile ${ref}`, { profileRef: ref, supported: ['arm-cortex-m', 'esp32s3', 'stm32u5a5'] });
    }
    if (profile.abstract === true) {
      throw openOcdBindingError('target/unsupported-profile', 'abstract-target-profile',
        `target profile ${ref} is abstract and cannot be bound to a debug session`, { profileRef: ref });
    }
    return profile;
  }
  if (!isPlainObject(raw)) {
    throw openOcdBindingError('target/invalid-profile', 'invalid-profile', 'targetProfile must be a profile object or profileRef string');
  }
  if (typeof raw.profileRef !== 'string' || raw.profileRef.trim() === '') {
    throw openOcdBindingError('target/invalid-profile', 'invalid-profile', 'targetProfile requires profileRef');
  }
  if (raw.abstract === true) {
    throw openOcdBindingError('target/unsupported-profile', 'abstract-target-profile',
      `target profile ${raw.profileRef} is abstract and cannot be bound to a debug session`, {
        profileRef: raw.profileRef,
      });
  }
  if (!isPlainObject(raw.debugBackend)) {
    throw openOcdBindingError('target/invalid-profile', 'invalid-debug-backend',
      `target profile ${raw.profileRef} has no debugBackend binding`, { profileRef: raw.profileRef });
  }
  const registered = DEFAULT_TARGET_PROFILES.get(raw.profileRef.trim());
  if (registered === null || registered === undefined) {
    throw openOcdBindingError('target/unsupported-profile', 'unknown-profile',
      `target profile object ${raw.profileRef} is not registered`, { profileRef: raw.profileRef });
  }
  if (raw.arch !== registered.arch || raw.profileRef !== registered.profileRef) {
    throw openOcdBindingError('target/invalid-profile', 'target-profile-conflict',
      `target profile object ${raw.profileRef} conflicts with the registered profile`, { profileRef: raw.profileRef });
  }
  const rawBackend = raw.debugBackend;
  const registeredBackend = registered.debugBackend;
  for (const key of ['backend', 'profile', 'transport', 'targetChip', 'targetName', 'targetConfig', 'boardConfig', 'interfaceConfig']) {
    if (rawBackend[key] !== registeredBackend[key]) {
      throw openOcdBindingError('target/invalid-profile', 'target-profile-conflict',
        `target profile object ${raw.profileRef} debugBackend.${key} conflicts with the registered profile`, {
          profileRef: raw.profileRef,
          field: key,
        });
    }
  }
  if (rawBackend.chipIdentity !== undefined && JSON.stringify(rawBackend.chipIdentity) !== JSON.stringify(registeredBackend.chipIdentity)) {
    throw openOcdBindingError('target/invalid-profile', 'target-profile-conflict',
      `target profile object ${raw.profileRef} debugBackend.chipIdentity conflicts with the registered profile`, {
        profileRef: raw.profileRef,
        field: 'chipIdentity',
      });
  }
  return registered;
}

function probeProfileRefOf(probe, binding) {
  if (probe === null || probe === undefined) return binding?.probeProfileRefs?.[0] ?? null;
  if (!isPlainObject(probe)) return null;
  const explicit = openOcdSafeText(probe.id) ?? openOcdSafeText(probe.probeProfileId) ?? openOcdSafeText(probe.probeProfileRef);
  if (explicit !== null) return explicit;
  const protocol = openOcdSafeText(probe.protocol) ?? openOcdSafeText(probe.probeProtocol);
  const transport = openOcdSafeText(probe.transport);
  const kind = openOcdSafeText(probe.kind)?.toLowerCase() ?? null;
  if (protocol === 'cmsis-dap-v2' || transport === 'winusb' || kind === 'cmsis-dap-v2' || kind === 'cmsis-dap') {
    return 'cmsis-dap-v2-winusb';
  }
  if (protocol === 'esp-usb-jtag' || transport === 'usb-serial' || kind === 'usb-jtag' || kind === 'usb-serial-function') {
    return 'esp32s3-usb-jtag';
  }
  return null;
}

function openOcdSafeText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * 解析 OpenOCD 版本能力策略：版本约束按后端声明的能力矩阵（profile + targetChip）
 * 解析；显式 expectedVersion/expectedVersions 仍作为受限覆盖，绝不当成全局解除固定。
 */
export function resolveOpenOcdVersionPolicy({
  profile = null,
  targetChip = null,
  targetProfile = null,
  targetProfileRef = null,
  expectedVersion = undefined,
  expectedVersions = null,
} = {}) {
  let resolvedProfile = openOcdSafeText(profile);
  let resolvedChip = openOcdSafeText(targetChip);
  let resolvedTargetProfileRef = openOcdSafeText(targetProfileRef);
  if (targetProfile !== null && targetProfile !== undefined) {
    const resolved = targetProfileOfOption({ targetProfile });
    resolvedProfile = openOcdSafeText(resolved.debugBackend?.profile) ?? resolvedProfile;
    resolvedChip = openOcdSafeText(resolved.debugBackend?.targetChip) ?? resolvedChip;
    resolvedTargetProfileRef = resolved.profileRef;
  }
  if (resolvedProfile === null) resolvedProfile = DEBUG_OPENOCD_PROFILE_ESP32_JTAG;
  if (resolvedProfile !== DEBUG_OPENOCD_PROFILE_ESP32_JTAG && resolvedProfile !== DEBUG_OPENOCD_PROFILE_SWD) {
    throw openOcdBindingError('device/unsupported', 'openocd-profile-invalid',
      `OpenOCD profile must be ${DEBUG_OPENOCD_PROFILE_ESP32_JTAG} or ${DEBUG_OPENOCD_PROFILE_SWD}`, {
        profile: resolvedProfile,
      });
  }
  if (resolvedProfile === DEBUG_OPENOCD_PROFILE_ESP32_JTAG && resolvedChip === null) {
    resolvedChip = DEBUG_OPENOCD_ESP32_TARGET_CHIP;
  }
  if (resolvedProfile === DEBUG_OPENOCD_PROFILE_SWD && resolvedChip === null) {
    resolvedChip = DEBUG_OPENOCD_SWD_TARGET_CHIP;
  }
  const matrixProfile = DEBUG_OPENOCD_CAPABILITY_MATRIX[resolvedProfile];
  const matrixTarget = matrixProfile?.targets?.[resolvedChip] ?? null;
  if (matrixTarget === null || !Array.isArray(matrixTarget.allowedVersions) || matrixTarget.allowedVersions.length === 0) {
    throw openOcdBindingError('device/unsupported', 'openocd-target-unsupported',
      `OpenOCD capability matrix has no version entry for profile ${resolvedProfile} target chip ${resolvedChip}`, {
        profile: resolvedProfile,
        targetChip: resolvedChip,
        targetProfileRef: resolvedTargetProfileRef,
      });
  }
  const matrixVersions = [...matrixTarget.allowedVersions];
  let allowedVersions = matrixVersions;
  let source = 'capability-matrix';
  if (Array.isArray(expectedVersions) && expectedVersions.length > 0) {
    if (expectedVersions.some((value) => typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError('OpenOCD expectedVersions must contain non-empty version strings');
    }
    const requested = [...new Set(expectedVersions.map((value) => value.trim()))];
    const disallowed = requested.filter((version) => !matrixVersions.includes(version));
    if (disallowed.length > 0) {
      throw openOcdBindingError('device/unsupported', 'openocd-version-not-allowed',
        `OpenOCD expectedVersions outside capability matrix for ${resolvedProfile}/${resolvedChip}: ${disallowed.join(', ')}`, {
          profile: resolvedProfile,
          targetChip: resolvedChip,
          requestedVersions: requested,
          allowedVersions: matrixVersions,
        });
    }
    allowedVersions = requested;
    source = 'explicit-list-within-matrix';
  } else if (expectedVersion !== undefined && expectedVersion !== null) {
    if (typeof expectedVersion !== 'string') {
      throw new TypeError('OpenOCD expectedVersion must be a non-empty string or null');
    }
    const text = expectedVersion.trim();
    if (text === '') throw new TypeError('OpenOCD expectedVersion must be a non-empty string or null');
    if (!matrixVersions.includes(text)) {
      throw openOcdBindingError('device/unsupported', 'openocd-version-not-allowed',
        `OpenOCD expectedVersion ${text} is outside capability matrix for ${resolvedProfile}/${resolvedChip}`, {
          profile: resolvedProfile,
          targetChip: resolvedChip,
          requestedVersions: [text],
          allowedVersions: matrixVersions,
        });
    }
    allowedVersions = [text];
    source = 'explicit-within-matrix';
  }
  return Object.freeze({
    profile: resolvedProfile,
    targetChip: resolvedChip,
    targetProfileRef: resolvedTargetProfileRef,
    allowedVersions: Object.freeze(allowedVersions),
    matrixAllowedVersions: Object.freeze(matrixVersions),
    expected: allowedVersions[0],
    source,
  });
}

export function openOcdVersionAllowed(policy, version) {
  if (typeof version !== 'string' || version.trim() === '') return false;
  const allowed = policy?.allowedVersions;
  return Array.isArray(allowed) && allowed.includes(version.trim());
}

/**
 * 按固定版本能力矩阵解析 fault 快照能力，区分：
 * - `verified`：矩阵明确有真实固定版本 OpenOCD + 真实硬件的完整证据；
 * - `unverified`：版本在矩阵允许范围，但仅由假进程证明通用 `reg <name>` 软件接口；
 * - `unsupported`：缺失/未知 profile、版本/目标不在矩阵、版本未观测，
 *   或目标未声明 fault 寄存器。
 *
 * 本函数是纯查询，不启动 OpenOCD、不访问探针/设备。
 */
export function resolveOpenOcdFaultSnapshotCapability({
  profile = null,
  targetChip = null,
  targetProfile = null,
  targetProfileRef = null,
  toolVersion = null,
} = {}) {
  let resolvedProfile = openOcdSafeText(profile);
  let resolvedChip = openOcdSafeText(targetChip);
  let resolvedTargetProfileRef = openOcdSafeText(targetProfileRef);
  const rawTargetProfile = targetProfile !== null && targetProfile !== undefined
    ? targetProfile
    : (resolvedProfile === null && resolvedTargetProfileRef !== null ? resolvedTargetProfileRef : null);
  let targetProfileProblem = false;
  if (rawTargetProfile !== null) {
    try {
      const resolved = targetProfileOfOption({ targetProfile: rawTargetProfile });
      resolvedProfile = openOcdSafeText(resolved.debugBackend?.profile) ?? resolvedProfile;
      resolvedChip = openOcdSafeText(resolved.debugBackend?.targetChip) ?? resolvedChip;
      resolvedTargetProfileRef = resolved.profileRef;
    } catch {
      targetProfileProblem = true;
      if (resolvedTargetProfileRef === null && typeof rawTargetProfile === 'string') {
        resolvedTargetProfileRef = openOcdSafeText(rawTargetProfile);
      }
    }
  }
  const version = openOcdSafeText(toolVersion);
  const matrixProfile = resolvedProfile === null
    ? null
    : DEBUG_OPENOCD_CAPABILITY_MATRIX[resolvedProfile] ?? null;
  if (targetProfileProblem || matrixProfile === null) {
    return Object.freeze({
      status: 'unsupported',
      profile: resolvedProfile,
      targetChip: resolvedChip,
      targetProfileRef: resolvedTargetProfileRef,
      transport: 'generic-reg',
      registers: [],
      versions: {},
      version,
      verification: 'none',
      reason: 'profile-unsupported',
      note: DEBUG_OPENOCD_FAULT_SNAPSHOT_NOTE,
    });
  }
  if (resolvedProfile === DEBUG_OPENOCD_PROFILE_ESP32_JTAG && resolvedChip === null) {
    resolvedChip = DEBUG_OPENOCD_ESP32_TARGET_CHIP;
  }
  if (resolvedProfile === DEBUG_OPENOCD_PROFILE_SWD && resolvedChip === null) {
    resolvedChip = DEBUG_OPENOCD_SWD_TARGET_CHIP;
  }
  const matrixTarget = matrixProfile.targets?.[resolvedChip] ?? null;
  const fault = matrixTarget?.faultSnapshot ?? null;
  const registers = Array.isArray(fault?.registers) ? [...fault.registers] : [];
  const versions = isPlainObject(fault?.versions) ? { ...fault.versions } : {};
  const base = {
    status: 'unsupported',
    profile: resolvedProfile,
    targetChip: resolvedChip ?? null,
    targetProfileRef: resolvedTargetProfileRef,
    transport: fault?.transport ?? 'generic-reg',
    registers,
    versions,
    version,
    verification: 'none',
    note: DEBUG_OPENOCD_FAULT_SNAPSHOT_NOTE,
  };
  if (fault === null || registers.length === 0) {
    return Object.freeze({ ...base, status: 'unsupported', reason: 'fault-registers-unavailable' });
  }
  if (version === null) {
    return Object.freeze({ ...base, status: 'unsupported', reason: 'tool-version-not-observed' });
  }
  const versionStatus = versions[version];
  if (versionStatus !== 'verified' && versionStatus !== 'unverified') {
    return Object.freeze({ ...base, status: 'unsupported', reason: 'openocd-version-unsupported' });
  }
  if (versionStatus === 'verified') {
    return Object.freeze({ ...base, status: 'verified', reason: null, verification: 'verified' });
  }
  return Object.freeze({
    ...base,
    status: 'unverified',
    reason: 'software-interface-only',
    verification: 'software-interface-only',
  });
}

function validateBindingOverrides(binding, options) {
  const conflicts = [];
  if (options.profile !== undefined && options.profile !== null && options.profile !== binding.profile) {
    conflicts.push({ field: 'profile', requested: options.profile, bound: binding.profile });
  }
  if (options.transport !== undefined && options.transport !== null && options.transport !== binding.transport) {
    conflicts.push({ field: 'transport', requested: options.transport, bound: binding.transport });
  }
  for (const field of ['targetConfig', 'targetName', 'targetChip', 'interfaceConfig']) {
    if (options[field] !== undefined && options[field] !== null && options[field] !== binding[field]) {
      conflicts.push({ field, requested: options[field], bound: binding[field] });
    }
  }
  if (binding.boardConfig !== null && options.boardConfig !== undefined && options.boardConfig !== null
    && options.boardConfig !== binding.boardConfig) {
    conflicts.push({ field: 'boardConfig', requested: options.boardConfig, bound: binding.boardConfig });
  }
  if (options.chipIdentity !== undefined && options.chipIdentity !== null
    && JSON.stringify(options.chipIdentity) !== JSON.stringify(binding.chipIdentity)) {
    conflicts.push({ field: 'chipIdentity', requested: options.chipIdentity, bound: binding.chipIdentity });
  }
  if (conflicts.length > 0) {
    const first = conflicts[0];
    throw openOcdBindingError('device/unsupported', 'target-binding-conflict',
      `explicit OpenOCD ${first.field} conflicts with Probe+TargetProfile binding`, { conflicts });
  }
}

/**
 * 按 Probe + TargetProfile 动态组装 OpenOCD 适配器绑定（纯函数，不启动进程）。
 *
 * - 目标 profile 决定传输/目标配置/目标名/芯片与硬件身份表；
 * - 探针必须通过与目标 profile 的兼容校验（防止 ESP32-S3 探针被误放给 STM32U5）；
 * - 版本约束来自后端能力矩阵，不以全局解除固定代替声明；
 * - 未给 targetProfile 时保持旧版显式 profile/自定义目标参数行为。
 */
export function composeOpenOcdBinding(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('OpenOCD binding options must be an object');
  const targetProfile = targetProfileOfOption(options);
  const explicitProbeProfile = options.probeProfile ?? null;
  const rawProbe = options.probe ?? null;
  if (rawProbe !== null && explicitProbeProfile !== null) {
    // 实际探针与静态 profile 同时出现时必须分别校验实际字段；静态 profile 绝不能补全/伪装实际探针。
    if (!isPlainObject(rawProbe)) {
      throw openOcdBindingError('device/unsupported', 'probe-profile-invalid', 'OpenOCD probe must be an object');
    }
    if (targetProfile !== null) {
      const actualProblem = probeTargetCompatibilityProblem(rawProbe, targetProfile);
      if (actualProblem !== null) {
        throw openOcdBindingError(actualProblem.code, actualProblem.reason, actualProblem.message, actualProblem.details ?? {});
      }
      const profileProblem = probeTargetCompatibilityProblem(explicitProbeProfile, targetProfile);
      if (profileProblem !== null) {
        throw openOcdBindingError(profileProblem.code, profileProblem.reason, profileProblem.message, profileProblem.details ?? {});
      }
      if (isPlainObject(explicitProbeProfile)
        && openOcdSafeText(explicitProbeProfile.id) !== null
        && openOcdSafeText(rawProbe.id ?? rawProbe.probeProfileId ?? rawProbe.probeProfileRef) !== null
        && openOcdSafeText(explicitProbeProfile.id) !== openOcdSafeText(rawProbe.id ?? rawProbe.probeProfileId ?? rawProbe.probeProfileRef)) {
        throw openOcdBindingError('device/unsupported', 'probe-profile-conflict',
          'explicit probeProfile conflicts with the actual probe profile identifier', {
            actual: openOcdSafeText(rawProbe.id ?? rawProbe.probeProfileId ?? rawProbe.probeProfileRef),
            declared: openOcdSafeText(explicitProbeProfile.id),
          });
      }
    }
  }
  const probe = rawProbe !== null ? rawProbe : explicitProbeProfile;
  if (targetProfile === null && (rawProbe !== null || explicitProbeProfile !== null)) {
    // legacy 显式 profile 路径没有 targetProfile 时也必须强制探针兼容检查，不能绕过。
    if (!isPlainObject(probe)) {
      throw openOcdBindingError('device/unsupported', 'probe-profile-invalid', 'OpenOCD probe must be an object');
    }
    const legacyProfileName = options.profile ?? DEBUG_OPENOCD_PROFILE_ESP32_JTAG;
    if (legacyProfileName !== DEBUG_OPENOCD_PROFILE_ESP32_JTAG && legacyProfileName !== DEBUG_OPENOCD_PROFILE_SWD) {
      throw new TypeError(`OpenOCD profile must be ${DEBUG_OPENOCD_PROFILE_ESP32_JTAG} or ${DEBUG_OPENOCD_PROFILE_SWD}`);
    }
    const expectedProbeProfile = legacyProfileName === DEBUG_OPENOCD_PROFILE_SWD
      ? CMSIS_DAP_V2_PROBE_PROFILE
      : ESP32S3_PROBE_PROFILE;
    const probeChecks = rawProbe !== null && explicitProbeProfile !== null
      ? [rawProbe, explicitProbeProfile]
      : [probe];
    for (const candidate of probeChecks) {
      const id = probeProfileRefOf(candidate, null);
      if (id === null) {
        throw openOcdBindingError('device/unsupported', 'probe-profile-unknown',
          'OpenOCD probe does not declare a recognized probe profile/protocol for legacy binding', {
            profile: legacyProfileName,
          });
      }
      if (id !== expectedProbeProfile.id) {
        throw openOcdBindingError('device/unsupported', 'probe-target-mismatch',
          `OpenOCD legacy profile ${legacyProfileName} requires probe profile ${expectedProbeProfile.id}, got ${id}`, {
            profile: legacyProfileName,
            probeProfileRef: id,
            requiredProbeProfileRef: expectedProbeProfile.id,
          });
      }
      const requiredCapability = legacyProfileName === DEBUG_OPENOCD_PROFILE_SWD ? 'swd' : 'jtag';
      if (expectedProbeProfile === CMSIS_DAP_V2_PROBE_PROFILE) {
        // CMSIS-DAP legacy SWD 路径按新契约只消费已验证能力：接受 verified SWD-only，
        // 拒绝仅自报 capabilities 的探针，且不与 profile 的固定 jtag:true 做精确等值比较。
        const legacyTargetProfile = {
          profileRef: CMSIS_DAP_V2_PROBE_PROFILE.targetProfileRefs[0],
          debugBackend: {
            probeProfileRefs: [CMSIS_DAP_V2_PROBE_PROFILE.id],
            requiredProbeCapabilities: { [requiredCapability]: true },
          },
        };
        const compatibility = probeTargetCompatibilityProblem(candidate, legacyTargetProfile);
        if (compatibility !== null) {
          throw openOcdBindingError(compatibility.code, compatibility.reason, compatibility.message, {
            ...(compatibility.details ?? {}),
            profile: legacyProfileName,
          });
        }
        continue;
      }
      const capabilities = isPlainObject(candidate.capabilities) ? candidate.capabilities : null;
      if (capabilities === null || capabilities[requiredCapability] !== true) {
        throw openOcdBindingError('device/unsupported', 'probe-capability-missing',
          `OpenOCD legacy probe ${id} lacks required capability ${requiredCapability}`, {
            profile: legacyProfileName,
            probeProfileRef: id,
            requiredCapability,
          });
      }
      if (capabilities !== null && expectedProbeProfile.capabilities !== undefined
        && Object.entries(expectedProbeProfile.capabilities).some(([key, value]) => capabilities[key] !== value)) {
        throw openOcdBindingError('device/unsupported', 'probe-capability-conflict',
          `OpenOCD legacy probe ${id} capabilities conflict with its registered profile`, {
            profile: legacyProfileName,
            probeProfileRef: id,
          });
      }
    }
  }
  if (targetProfile !== null) {
    if (probe !== null) {
      const compatibility = probeTargetCompatibilityProblem(probe, targetProfile);
      if (compatibility !== null) {
        throw openOcdBindingError(compatibility.code, compatibility.reason, compatibility.message, compatibility.details ?? {});
      }
    } else {
      throw openOcdBindingError('device/unsupported', 'probe-target-mismatch',
        'targetProfile binding requires an actual probe or probeProfile for compatibility validation', {
          targetProfileRef: targetProfile.profileRef,
        });
    }
    const backend = targetProfile.debugBackend;
    const binding = Object.freeze({
      profile: openOcdText(backend.profile, 'OpenOCD profile'),
      transport: openOcdText(backend.transport, 'OpenOCD transport'),
      targetChip: openOcdToken(backend.targetChip, 'OpenOCD targetChip'),
      targetName: openOcdToken(backend.targetName, 'OpenOCD targetName'),
      targetConfig: typeof backend.targetConfig === 'string' && backend.targetConfig.trim() !== ''
        ? openOcdConfigPath(backend.targetConfig, 'OpenOCD targetConfig')
        : null,
      boardConfig: typeof backend.boardConfig === 'string' && backend.boardConfig.trim() !== ''
        ? openOcdConfigPath(backend.boardConfig, 'OpenOCD boardConfig')
        : null,
      interfaceConfig: typeof backend.interfaceConfig === 'string' && backend.interfaceConfig.trim() !== ''
        ? openOcdConfigPath(backend.interfaceConfig, 'OpenOCD interfaceConfig')
        : (backend.transport === DEBUG_OPENOCD_SWD_TRANSPORT ? CMSIS_DAP_V2_OPENOCD_INTERFACE_CONFIG : null),
      chipIdentity: backend.chipIdentity ?? null,
      targetProfileRef: targetProfile.profileRef,
      probeProfileRef: probeProfileRefOf(probe, backend),
      probeProtocol: openOcdSafeText(probe?.protocol) ?? null,
      probeTransport: openOcdSafeText(probe?.transport) ?? null,
      probeTargetRef: openOcdSafeText(probe?.probeRef) ?? null,
      expectedSerial: options.expectedSerial ?? null,
      adapterSerial: options.adapterSerial ?? options.expectedSerial ?? null,
      versionPolicy: null,
    });
    validateBindingOverrides(binding, options);
    const versionPolicy = resolveOpenOcdVersionPolicy({
      profile: binding.profile,
      targetChip: binding.targetChip,
      targetProfile,
      expectedVersion: options.expectedVersion,
      expectedVersions: options.expectedVersions ?? null,
    });
    return Object.freeze({
      ...binding,
      versionPolicy,
      allowedVersions: versionPolicy.allowedVersions,
    });
  }
  const profile = options.profile ?? DEBUG_OPENOCD_PROFILE_ESP32_JTAG;
  if (profile !== DEBUG_OPENOCD_PROFILE_ESP32_JTAG && profile !== DEBUG_OPENOCD_PROFILE_SWD) {
    throw new TypeError(`OpenOCD profile must be ${DEBUG_OPENOCD_PROFILE_ESP32_JTAG} or ${DEBUG_OPENOCD_PROFILE_SWD}`);
  }
  const isSwd = profile === DEBUG_OPENOCD_PROFILE_SWD;
  if (isSwd) {
    if (options.interfaceConfig !== undefined && options.interfaceConfig !== null
      && (typeof options.interfaceConfig !== 'string' || options.interfaceConfig.trim() === '')) {
      throw new TypeError('OpenOCD interfaceConfig must be a non-empty string or null');
    }
    if (options.targetConfig !== undefined && options.targetConfig !== null
      && (typeof options.targetConfig !== 'string' || options.targetConfig.trim() === '')) {
      throw new TypeError('OpenOCD targetConfig must be a non-empty string or null');
    }
  }
  const targetChip = isSwd
    ? openOcdToken(options.targetChip ?? DEBUG_OPENOCD_SWD_TARGET_CHIP, 'OpenOCD targetChip')
    : DEBUG_OPENOCD_ESP32_TARGET_CHIP;
  const binding = Object.freeze({
    profile,
    transport: isSwd ? DEBUG_OPENOCD_SWD_TRANSPORT : 'jtag',
    targetChip,
    targetName: isSwd
      ? openOcdToken(options.targetName ?? DEBUG_OPENOCD_SWD_TARGET_NAME, 'OpenOCD targetName')
      : DEBUG_OPENOCD_CPU0,
    targetConfig: isSwd
      ? (typeof options.targetConfig === 'string' && options.targetConfig.trim() !== ''
        ? openOcdConfigPath(options.targetConfig, 'OpenOCD targetConfig')
        : DEBUG_OPENOCD_SWD_TARGET_CONFIG)
      : null,
    boardConfig: isSwd ? null : openOcdConfigPath(options.boardConfig ?? DEBUG_OPENOCD_BOARD_CONFIG, 'OpenOCD boardConfig'),
    interfaceConfig: isSwd
      ? (typeof options.interfaceConfig === 'string' && options.interfaceConfig.trim() !== ''
        ? openOcdConfigPath(options.interfaceConfig, 'OpenOCD interfaceConfig')
        : DEBUG_OPENOCD_SWD_INTERFACE_CONFIG)
      : null,
    chipIdentity: options.chipIdentity ?? null,
    targetProfileRef: null,
    probeProfileRef: openOcdSafeText(probe?.id) ?? null,
    probeProtocol: openOcdSafeText(probe?.protocol) ?? null,
    probeTransport: openOcdSafeText(probe?.transport) ?? null,
    probeTargetRef: openOcdSafeText(probe?.probeRef) ?? null,
    expectedSerial: options.expectedSerial ?? null,
    adapterSerial: options.adapterSerial ?? options.expectedSerial ?? null,
    versionPolicy: null,
  });
  const versionPolicy = resolveOpenOcdVersionPolicy({
    profile,
    targetChip,
    expectedVersion: options.expectedVersion,
    expectedVersions: options.expectedVersions ?? null,
  });
  return Object.freeze({
    ...binding,
    versionPolicy,
    allowedVersions: versionPolicy.allowedVersions,
  });
}

export function resolveOpenOcdBackendBinding(options = {}) {
  try {
    return { ok: true, value: composeOpenOcdBinding(options) };
  } catch (error) {
    if (error !== null && typeof error === 'object' && typeof error.code === 'string') {
      return {
        ok: false,
        code: error.code,
        reason: error.reason ?? 'binding-invalid',
        message: error.message,
        error: { code: error.code, reason: error.reason ?? 'binding-invalid', message: error.message, details: error.details ?? {} },
      };
    }
    return {
      ok: false,
      code: 'device/unsupported',
      reason: 'binding-invalid',
      message: error instanceof Error ? error.message : String(error),
      error: { code: 'device/unsupported', reason: 'binding-invalid', message: error instanceof Error ? error.message : String(error), details: {} },
    };
  }
}

/** Tcl RPC 的结果包一层 catch：错误和正常结果都以固定前缀回来，不靠猜。 */
const TCL_OK = '##SKYLIGHT-OK:';
const TCL_ERR = '##SKYLIGHT-ERR:';
const STATE_CHANGING = new Set(['halt', 'resume']);
const CONNECT_WINDOW_END_METHODS = new Set(['halt', 'capture', 'step', 'reset']);

const TCL_QUOTED_WORD = '"(?:[^"\\\r\n]|\\.)+"';
const TCL_ALLOWED_COMMAND_PATTERNS = Object.freeze([
  /^transport select$/,
  /^targets(?: [A-Za-z0-9._:-]+)?$/,
  /^dap info$/,
  /^dap apsel [0-9]+$/,
  /^[A-Za-z0-9._:-]+ curstate$/,
  /^reg [A-Za-z0-9_]+$/,
  /^regs$/,
  /^halt$/,
  /^resume$/,
  /^step$/,
  /^reset (?:halt|run|init)$/,
  /^read_memory 0x[0-9a-fA-F]+ 32 [0-9]+$/,
  /^bp$/,
  /^wp$/,
  /^bp 0x[0-9a-fA-F]+ [0-9]+ hw$/,
  /^rbp 0x[0-9a-fA-F]+$/,
  /^wp 0x[0-9a-fA-F]+ [0-9]+ (?:r|w|rw)$/,
  /^rwp 0x[0-9a-fA-F]+$/,
  new RegExp(`^program_esp ${TCL_QUOTED_WORD} 0x[0-9a-fA-F]+(?: verify)?$`),
  new RegExp(`^flash write_image erase ${TCL_QUOTED_WORD} 0x[0-9a-fA-F]+ bin$`),
  new RegExp(`^flash verify_image ${TCL_QUOTED_WORD} 0x[0-9a-fA-F]+ bin$`),
  /^flash erase_address 0x[0-9a-fA-F]+ 0x[0-9a-fA-F]+$/,
]);

export function openOcdRegisterName(name) {
  if (typeof name !== 'string') return null;
  const key = name.trim().toLowerCase();
  if (!/^[a-z0-9_]+$/.test(key)) return null;
  if (key === 'psr' || key === 'xpsr') return 'xPSR';
  return key;
}

export function tclScriptFor(command) {
  if (typeof command !== 'string' || command.trim() === '' || command.length > 8192) {
    throw new TypeError('OpenOCD Tcl command must be a non-empty string up to 8192 characters');
  }
  assertNoControl(command, 'OpenOCD Tcl command');
  if (!TCL_ALLOWED_COMMAND_PATTERNS.some((pattern) => pattern.test(command))) {
    throw new TypeError(`OpenOCD Tcl command is not in the allowed command whitelist: ${command.slice(0, 64)}`);
  }
  // Tcl 的 `catch script resultVar` 在成功和失败时都把结果/错误写进 __skylight_err；
  // __skylight_ret 只由本包装创建。成功分支必须读 __skylight_err（Phase B 实机曾在
  // 这里误读 __skylight_ret，真实 OpenOCD 返回 can't read ...: no such variable）。
  return `if {[catch {${command}} __skylight_err]} {set __skylight_ret "${TCL_ERR}$__skylight_err"} else {set __skylight_ret "${TCL_OK}$__skylight_err"}`;
}

/**
 * OpenOCD 启动参数（数组，不经 shell）。
 *
 * `-c` 的顺序就是 OpenOCD 的处理顺序：先把三个服务器配置好，再加载板级配置；
 * `tcl_port 0` 的含义是自动挑一个端口，不是禁用——实际端口从日志解析。
 */
export function buildOpenOcdArgs(options = {}) {
  const {
    scriptsDir,
    boardConfig = undefined,
    adapterSerial = null,
    profile = undefined,
    transport = undefined,
    interfaceConfig = undefined,
    targetConfig = undefined,
    targetProfile = undefined,
    targetProfileRef = undefined,
    probe = undefined,
    probeProfile = undefined,
    expectedVersion = undefined,
    expectedVersions = undefined,
  } = options ?? {};
  if (typeof scriptsDir !== 'string' || scriptsDir.trim() === '') {
    throw new TypeError('OpenOCD 适配器需要 scriptsDir');
  }
  if (adapterSerial !== null && (typeof adapterSerial !== 'string' || adapterSerial.trim() === '')) {
    throw new TypeError('OpenOCD adapterSerial 必须是非空字符串或 null');
  }
  const safeAdapterSerial = adapterSerial === null ? null : openOcdToken(adapterSerial, 'OpenOCD adapterSerial');
  const dynamic = targetProfile !== undefined || targetProfileRef !== undefined || probe !== undefined || probeProfile !== undefined;
  if (!dynamic && profile !== undefined && profile !== null
    && profile !== DEBUG_OPENOCD_PROFILE_ESP32_JTAG && profile !== DEBUG_OPENOCD_PROFILE_SWD) {
    throw new TypeError(`OpenOCD profile must be ${DEBUG_OPENOCD_PROFILE_ESP32_JTAG} or ${DEBUG_OPENOCD_PROFILE_SWD}`);
  }
  const binding = composeOpenOcdBinding({
    profile: profile === undefined ? null : profile,
    transport: transport === undefined ? null : transport,
    interfaceConfig,
    targetConfig,
    boardConfig,
    adapterSerial,
    targetProfile,
    targetProfileRef,
    probe,
    probeProfile,
    expectedVersion,
    expectedVersions,
  });
  const serverArgs = [
    '-s', scriptsDir,
    '-c', 'gdb_port disabled',
    '-c', 'telnet_port disabled',
    '-c', 'tcl_port 0',
    '-c', 'bindto 127.0.0.1',
  ];
  if (binding.profile === DEBUG_OPENOCD_PROFILE_SWD) {
    if (transport !== undefined && transport !== null && transport !== DEBUG_OPENOCD_SWD_TRANSPORT) {
      throw new TypeError(`OpenOCD SWD profile requires transport ${DEBUG_OPENOCD_SWD_TRANSPORT}`);
    }
    const resolvedInterface = binding.interfaceConfig ?? DEBUG_OPENOCD_SWD_INTERFACE_CONFIG;
    const resolvedTarget = binding.targetConfig ?? DEBUG_OPENOCD_SWD_TARGET_CONFIG;
    return [
      ...serverArgs,
      '-f', resolvedInterface,
      ...safeAdapterSerial === null ? [] : ['-c', `adapter serial ${safeAdapterSerial}`],
      '-c', `transport select ${DEBUG_OPENOCD_SWD_TRANSPORT}`,
      '-f', resolvedTarget,
    ];
  }
  const resolvedBoard = binding.boardConfig ?? boardConfig;
  if (typeof resolvedBoard !== 'string' || resolvedBoard.trim() === '') {
    throw new TypeError('OpenOCD boardConfig must be a non-empty string');
  }
  openOcdConfigPath(resolvedBoard, 'OpenOCD boardConfig');
  return [
    ...serverArgs,
    ...safeAdapterSerial === null ? [] : ['-c', `adapter serial ${safeAdapterSerial}`],
    '-f', resolvedBoard,
  ];
}

/** OpenOCD 安装树里的 scripts 目录：`<root>/bin/openocd.exe` → `<root>/share/openocd/scripts`。 */
export function openOcdScriptsDirFor(command) {
  return resolve(dirname(command), '..', 'share', 'openocd', 'scripts');
}

function assertTclWordText(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x1a || code < 0x20 || code === 0x7f) {
      throw new TypeError(`${label} must not contain control characters`);
    }
  }
  return value;
}

/**
 * 把单个路径/参数编码成 Tcl 双引号词，转义反斜杠、双引号、$ 与方括号，
 * 并拒绝控制字符（含 Tcl 帧分隔符 0x1A），避免命令注入或分帧破坏。
 */
export function quoteOpenOcdTclWord(value) {
  const text = assertTclWordText(value, 'Tcl word');
  return `"${text.replace(/[\\"$[\]]/g, (char) => `\\${char}`)}"`;
}

function validateFlashImagePath(imagePath) {
  if (typeof imagePath !== 'string' || imagePath.trim() === '') {
    throw new TypeError('OpenOCD flash imagePath must be a non-empty string');
  }
  const pathText = assertTclWordText(imagePath.trim(), 'OpenOCD flash imagePath');
  if (pathText.length > DEBUG_OPENOCD_FLASH_PATH_MAX_CHARS) {
    throw new TypeError('OpenOCD flash imagePath is too long');
  }
  return pathText;
}

/**
 * OpenOCD/ESP32 官方 esp_common.cfg `program_esp <filename> [args]` 命令构造。
 * 只有字面 `verify` 选项启用校验；关闭时必须省略该选项，绝不能传 1/0
 * （官方 foreach 会把非选项词当作 address 覆盖目标偏移）。
 */
export function buildOpenOcdFlashProgramCommand({ imagePath, offset, verify = true } = {}) {
  const pathText = validateFlashImagePath(imagePath);
  const parsedOffset = parseOffsetValue(offset);
  if (parsedOffset === null) {
    throw new TypeError('OpenOCD flash offset must be a non-negative hex or decimal offset');
  }
  if (typeof verify !== 'boolean') throw new TypeError('OpenOCD flash verify must be a boolean');
  const offsetHex = formatOffsetHex(parsedOffset);
  return {
    command: `program_esp ${quoteOpenOcdTclWord(pathText)} ${offsetHex}${verify ? ' verify' : ''}`,
    offsetHex,
    verify,
  };
}

/** OpenOCD 通用 SWD 目标：`flash write_image erase <file> <offset> bin`。 */
export function buildOpenOcdSwdWriteCommand({ imagePath, offset } = {}) {
  const pathText = validateFlashImagePath(imagePath);
  const parsedOffset = parseOffsetValue(offset);
  if (parsedOffset === null) {
    throw new TypeError('OpenOCD flash offset must be a non-negative hex or decimal offset');
  }
  const offsetHex = formatOffsetHex(parsedOffset);
  return {
    command: `flash write_image erase ${quoteOpenOcdTclWord(pathText)} ${offsetHex} bin`,
    offsetHex,
  };
}

/** OpenOCD 通用 SWD 目标：`flash verify_image <file> <offset> bin`。 */
export function buildOpenOcdSwdVerifyCommand({ imagePath, offset } = {}) {
  const pathText = validateFlashImagePath(imagePath);
  const parsedOffset = parseOffsetValue(offset);
  if (parsedOffset === null) {
    throw new TypeError('OpenOCD flash offset must be a non-negative hex or decimal offset');
  }
  const offsetHex = formatOffsetHex(parsedOffset);
  return {
    command: `flash verify_image ${quoteOpenOcdTclWord(pathText)} ${offsetHex} bin`,
    offsetHex,
  };
}

/** OpenOCD `flash erase_address <address> <length>` 命令构造（显式范围，不猜整片）。 */
export function buildOpenOcdFlashEraseCommand({ offset, size } = {}) {
  const parsedOffset = parseOffsetValue(offset);
  if (parsedOffset === null) {
    throw new TypeError('OpenOCD erase offset must be a non-negative hex or decimal offset');
  }
  const parsedSize = parseSizeValue(size);
  if (parsedSize === null || parsedSize <= 0) {
    throw new TypeError('OpenOCD erase size must be a positive size');
  }
  const offsetHex = formatOffsetHex(parsedOffset);
  const sizeHex = formatOffsetHex(parsedSize);
  return {
    command: `flash erase_address ${offsetHex} ${sizeHex}`,
    offsetHex,
    sizeHex,
    size: parsedSize,
  };
}

function macMatchOf(text) {
  return /esp_usb_jtag: serial \(([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})\)/.exec(text)?.[1] ?? null;
}

function swdSerialMatchOf(text) {
  const match = /CMSIS-DAP: Serial#\s*=\s*([^\s,]+)/.exec(text)
    ?? /Using CMSIS-DAPv2 interface[^\n]*serial=([^\s,]+)/.exec(text)
    ?? /CMSIS-DAP[^\n]*serial[=:]\s*([^\s,]+)/i.exec(text);
  return match?.[1]?.trim() || null;
}

function swdDpidrMatchOf(text) {
  const match = /SWD DPIDR\s+(0x[0-9A-Fa-f]+)/.exec(text);
  return match?.[1]?.toLowerCase() ?? null;
}

/** 解析 `dap info` 的 AP/ROM table 输出；只有可识别的结构证据才算确认。 */
function parseDapInfoOutput(raw) {
  const text = String(raw ?? '');
  const apId = /AP ID register\s+(0x[0-9a-fA-F]+)/i.exec(text)?.[1]?.toLowerCase() ?? null;
  const memApBase = /MEM-AP BASE\s+(0x[0-9a-fA-F]+)/i.exec(text)?.[1]?.toLowerCase() ?? null;
  const components = [...text.matchAll(/Component base address\s+(0x[0-9a-fA-F]+)/gi)]
    .map((match) => match[1].toLowerCase());
  const romTable = /Valid ROM table present|ROM table/i.test(text);
  return {
    apId,
    memApBase,
    romTable,
    components,
    recognized: apId !== null || memApBase !== null || components.length > 0 || /Type is MEM-AP/i.test(text),
  };
}

/**
 * 用实际读到的芯片标识寄存器值（不是构造配置）映射出观测芯片；证据缺失/畸形为
 * 未确认，未命中期望表为器件不符。两者都在任何写/擦/复位命令前拒绝。
 */
function parseSwdChipIdentity(raw, spec, { expectedChip }) {
  const text = String(raw ?? '').trim();
  if (text === '') {
    return {
      ok: false,
      failure: failure('device/unverified', 'OpenOCD 未返回 SWD 芯片标识，无法确认目标器件', {
        details: {
          reason: 'chip-identity-missing',
          source: spec.source,
          register: spec.register,
          mask: spec.mask,
          expectedChip,
        },
      }),
    };
  }
  const tokens = [...text.matchAll(/0x[0-9a-fA-F]+/g)];
  const compact = /^[{}0-9a-fA-Fx\s]+$/i.test(text);
  if (tokens.length !== 1 || !compact || tokens[0][0].length > 10) {
    return {
      ok: false,
      failure: failure('device/unverified', 'OpenOCD 返回的 SWD 芯片标识畸形，无法确认目标器件', {
        details: {
          reason: 'chip-identity-malformed',
          source: spec.source,
          register: spec.register,
          mask: spec.mask,
          expectedChip,
          raw: text.slice(0, 128),
        },
      }),
    };
  }
  const rawValue = Number.parseInt(tokens[0][0].slice(2), 16) >>> 0;
  const deviceIdValue = (rawValue & spec.maskValue) >>> 0;
  const deviceId = canonicalHexId(deviceIdValue);
  const chip = spec.ids[deviceId] ?? null;
  if (chip === null) {
    return {
      ok: false,
      failure: failure('device/target-absent', `SWD 硬件芯片标识 ${deviceId} 与配置目标 ${expectedChip} 不符`, {
        details: {
          reason: 'chip-identity-mismatch',
          source: spec.source,
          register: spec.register,
          mask: spec.mask,
          expectedChip,
          expectedDeviceIds: Object.keys(spec.ids),
          observedDeviceId: deviceId,
          rawIdcode: canonicalHexWord(rawValue),
        },
      }),
    };
  }
  return {
    ok: true,
    value: Object.freeze({
      source: spec.source,
      register: spec.register,
      width: 32,
      mask: spec.mask,
      rawValue: canonicalHexWord(rawValue),
      deviceId,
      chip,
    }),
  };
}

function classifyStartupFailure(text, exitCode) {
  if (/couldn't bind tcp server|Address already in use|bind.*failed|already listening/i.test(text)) {
    return failure('device/busy', 'OpenOCD 的 Tcl 控制口绑定失败（端口占用或 bindto 被拒）', {
      details: { reason: 'tcl-port-busy', exitCode },
    });
  }
  if (/no device found|unable to open.*(?:device|libusb)|LIBUSB_ERROR|Failed to open.*device|no matching device/i.test(text)) {
    return failure('device/unsupported', 'OpenOCD 没有找到可用的调试探针设备', {
      details: { reason: 'probe-not-found', exitCode },
    });
  }
  if (/Open On-Chip Debugger/.test(text) && exitCode !== null) {
    return failure('device/outcome-unknown', 'OpenOCD 在 Tcl 控制口就绪前退出', {
      details: { reason: 'tool-exited-before-tcl-port', exitCode },
    });
  }
  return failure('device/outcome-unknown', 'OpenOCD 启动失败', {
    details: { reason: 'tool-start-failed', exitCode },
  });
}

function escapeRegExpText(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 仅匹配明确指向当前 `reg <name>` 缺失的 Tcl 错误，禁止跨子句吞掉目标/设备 not found。 */
function isRegisterMissingMessage(text, registerName) {
  const name = escapeRegExpText(registerName);
  return new RegExp(`\\b(?:invalid|unknown)\\s+register\\s+["']?${name}["']?\\b`, 'i').test(text)
    || /\b(?:invalid|unknown)\s+register\s+name\b/i.test(text)
    || new RegExp(`\\bno\\s+such\\s+register(?:\\s+["']?${name}["']?)?\\b`, 'i').test(text)
    || new RegExp(`\\bregister\\s+["']?${name}["']?\\s+not\\s+found\\b`, 'i').test(text)
    || /\b(?:can't|cannot|unable\s+to)\s+find\s+register\b/i.test(text);
}

const FAULT_DETAIL_MAX_CHARS = 256;

/** fault 诊断 detail：去 ANSI/控制字符、压成单行，并脱敏 Windows/POSIX 路径。 */
function sanitizeFaultDetail(value) {
  let text = String(value ?? '');
  text = text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b[P^_][^\u001b]*(?:\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  text = text
    .replace(/[A-Za-z]:[\\/][^\s"'<>|,;]*/g, '<path>')
    .replace(/(^|[\s"'(=\[{,:])\/(?:[^\s"'<>|,;]*)/g, '$1<path>');
  return text.replace(/\s+/g, ' ').trim().slice(0, FAULT_DETAIL_MAX_CHARS).trim();
}

function malformedRegisterDetailOf(reply) {
  const raw = String(reply?.value ?? '');
  return sanitizeFaultDetail(`malformed register value: ${raw === '' ? '(empty)' : raw}`);
}

function tclFailureOf(message, command, operationId) {
  const text = String(message ?? '').trim();
  const notExamined = /not examined|no target|invalid target|target.*not.*examined/i.test(text);
  const registerMatch = /^reg ([A-Za-z0-9_]+)$/.exec(String(command ?? ''));
  const registerMissing = !notExamined
    && registerMatch !== null
    && isRegisterMissingMessage(text, registerMatch[1]);
  const reason = notExamined
    ? 'target-not-examined'
    : (registerMissing ? 'register-missing' : 'tcl-command-failed');
  return failure(
    notExamined ? 'device/target-absent' : 'device/outcome-unknown',
    `OpenOCD 命令 ${command} 失败：${text === '' ? '未给出原因' : text}`,
    {
      details: {
        reason,
        command,
        ...registerMissing ? { register: registerMatch[1] } : {},
        tclError: text.slice(0, 512),
        ...typeof operationId === 'string' && operationId !== '' ? { operationId } : {},
      },
    },
  );
}

function parseRegister(raw, name) {
  const text = String(raw ?? '');
  const value = /0x[0-9a-fA-F]+/.exec(text)?.[0] ?? null;
  return value === null ? null : { name, value: value.toLowerCase(), raw: text.slice(0, 128) };
}

/** `esp32s3.cpu0 curstate` 的读数；其它文本一律 unknown，不猜。 */
function parseTargetState(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (/\bhalted\b|\bstopped\b/.test(text)) return 'halted';
  if (/\brunning\b|\bresumed\b/.test(text)) return 'running';
  return 'unknown';
}

/**
 * OpenOCD 的 `targets` 在真实板上返回表格（TargetName/Type/Endian/TapName/State），
 * 假工具可以返回裸名字。两种形状都归一成干净的名字数组，避免把表头当目标名。
 */
function parseTargetsOutput(raw) {
  const text = String(raw ?? '');
  const names = [];
  const states = {};
  const types = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\*?\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
    if (match === null) continue;
    names.push(match[2]);
    types[match[2]] = match[3];
    states[match[2]] = parseTargetState(match[6]);
  }
  if (names.length > 0) return { names, states, types };
  const bare = text.trim().split(/\s+/).filter(Boolean);
  return { names: bare, states, types };
}

/**
 * `read_memory <addr> 32 <count>` 的回包按 0x 词法拆；必须精确匹配期望字节数。
 * 多出的地址回显/额外 word 一律按畸形处理，绝不静默取前几个 word。
 */
function parseMemoryWords(raw, expectedBytes) {
  if (!Number.isInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes % 4 !== 0) return null;
  const text = String(raw ?? '');
  const tokens = text.match(/0x[0-9a-fA-F]+/g) ?? [];
  if (tokens.length !== expectedBytes / 4) return null;
  const words = [];
  for (const token of tokens) {
    if (token.length > 10) return null;
    words.push(token.toLowerCase());
  }
  return words;
}

function parseSingleMemoryWord(raw) {
  const words = parseMemoryWords(raw, 4);
  if (words === null || words.length !== 1) return null;
  return Number.parseInt(words[0].slice(2), 16) >>> 0;
}

function uidHexOfWords(words) {
  if (!Array.isArray(words) || words.length !== 3) return null;
  if (words.some((word) => typeof word !== 'string' || !/^0x[0-9a-f]{1,8}$/.test(word))) return null;
  return words.map((word) => word.slice(2).padStart(8, '0')).join('').toUpperCase();
}

/** `bp` / `wp` 列表里的地址（真实 OpenOCD 的输出格式见 Phase 2A 证据）。 */
function parseAddressList(raw, pattern) {
  const addresses = [];
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (match !== null) addresses.push(match[1].toLowerCase());
  }
  return addresses;
}

const BP_ADDRESS_PATTERN = /addr=(0x[0-9a-fA-F]+)/;
const WP_ADDRESS_PATTERN = /address:\s*(0x[0-9a-fA-F]+)/;

/** OpenOCD Tcl 错误里的资源/重复语义映射到既有 device/*；其它错误保持 unknown。 */
function debugCommandFailure(reply, { address = null, kind = 'command' } = {}) {
  const details = reply?.error?.details ?? {};
  const text = String(details.tclError ?? reply?.error?.message ?? '');
  if (/no free|Can not find free|Hardware resource already used|resource/i.test(text)) {
    return failure('device/busy', `OpenOCD ${kind} 资源不足：${text.slice(0, 200)}`, {
      details: { ...details, reason: 'no-free-slot', address },
    });
  }
  if (/already set|already configured/i.test(text)) {
    return failure('device/busy', `OpenOCD ${kind} 已存在：${text.slice(0, 200)}`, {
      details: { ...details, reason: `${kind}-exists`, address },
    });
  }
  if (/no (breakpoint|watchpoint) at address|not found/i.test(text)) {
    return failure('device/not-found', `OpenOCD 没有可移除的 ${kind}：${text.slice(0, 200)}`, {
      details: { ...details, reason: `${kind}-not-found`, address },
    });
  }
  return reply;
}

/**
 * @param {{
 *   command: string,
 *   prefixArgs?: string[],
 *   scriptsDir: string,
 *   boardConfig?: string,
 *   env?: object,
 *   spawn?: Function,
 *   platform?: string,
 *   now?: () => number,
 *   startupTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   connectTimeoutMs?: number,
 *   connectionLogSettleMs?: number,
 *   responseLimitBytes?: number,
 *   closeGraceMs?: number,
 *   killWaitMs?: number,
 *   expectedVersion?: string,
 *   processTreeFactory?: Function | null,
 *   setTimer?: Function,
 *   clearTimer?: Function,
 * }} options
 */
export function createOpenOcdAdapter({
  command,
  prefixArgs = [],
  scriptsDir,
  boardConfig = undefined,
  env = process.env,
  spawn = nodeSpawn,
  platform = process.platform,
  now = Date.now,
  startupTimeoutMs = DEBUG_OPENOCD_STARTUP_TIMEOUT_MS,
  requestTimeoutMs = DEBUG_OPENOCD_COMMAND_TIMEOUT_MS,
  connectTimeoutMs = DEBUG_OPENOCD_CONNECT_TIMEOUT_MS,
  connectionLogSettleMs = DEBUG_OPENOCD_CONNECTION_LOG_SETTLE_MS,
  responseLimitBytes = DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES,
  closeGraceMs = DEBUG_OPENOCD_CLOSE_GRACE_MS,
  killWaitMs = DEBUG_OPENOCD_KILL_WAIT_MS,
  expectedVersion = undefined,
  expectedVersions = undefined,
  expectedSerial = null,
  adapterSerial = expectedSerial,
  profile = undefined,
  transport = undefined,
  interfaceConfig = undefined,
  targetConfig = undefined,
  targetName = undefined,
  targetChip = undefined,
  chipIdentity = undefined,
  targetProfile = undefined,
  targetProfileRef = undefined,
  probe = undefined,
  probeProfile = undefined,
  accessPolicy = null,
  securityPolicy = null,
  rdpLevel = undefined,
  trustZone = undefined,
  accessDomain = undefined,
  processTreeFactory = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof command !== 'string' || command.trim() === '') throw new TypeError('OpenOCD 适配器需要 command');
  if (typeof scriptsDir !== 'string' || scriptsDir.trim() === '') throw new TypeError('OpenOCD 适配器需要 scriptsDir');
  if (!Array.isArray(prefixArgs) || prefixArgs.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('OpenOCD prefixArgs 必须是字符串数组');
  }
  if (typeof spawn !== 'function') throw new TypeError('OpenOCD spawn 必须是函数');
  if (expectedSerial !== null && (typeof expectedSerial !== 'string' || expectedSerial.trim() === '')) {
    throw new TypeError('OpenOCD expectedSerial 必须是非空字符串或 null');
  }
  if (adapterSerial !== null && (typeof adapterSerial !== 'string' || adapterSerial.trim() === '')) {
    throw new TypeError('OpenOCD adapterSerial 必须是非空字符串或 null');
  }
  const binding = composeOpenOcdBinding({
    profile,
    transport,
    interfaceConfig,
    targetConfig,
    targetName,
    targetChip,
    boardConfig,
    chipIdentity,
    targetProfile,
    targetProfileRef,
    probe,
    probeProfile,
    expectedVersion,
    expectedVersions,
    expectedSerial,
    adapterSerial,
  });
  profile = binding.profile;
  let resolvedTargetProfile = targetProfileOfOption({ targetProfile, targetProfileRef });
  const isSwdProfile = binding.profile === DEBUG_OPENOCD_PROFILE_SWD;
  const activeTarget = binding.targetName;
  const activeChip = binding.targetChip;
  if (resolvedTargetProfile === null && isSwdProfile) {
    // 仅按注册表已知芯片补全明确 ARM profile（如 flash 后端按 targetChip=stm32u5a5 组装）；
    // 自定义未知 SWD targetChip 不回落任何架构假设，下面结构化拒绝。
    const known = DEFAULT_TARGET_PROFILES.get(activeChip);
    if (known !== undefined && known !== null && known.abstract !== true && known.arch === TARGET_PROFILE_ARM_CORTEX_M) {
      resolvedTargetProfile = known;
    }
  }
  const policyAliases = resolveStm32U5AccessPolicyAliases({ accessPolicy, securityPolicy });
  if (policyAliases.ok !== true) {
    throw openOcdBindingError(policyAliases.error.code, policyAliases.error.reason,
      policyAliases.error.message, policyAliases.error.details ?? {});
  }
  const resolvedAccessPolicy = policyAliases.policy ?? (
    rdpLevel !== undefined || trustZone !== undefined || accessDomain !== undefined
      ? { operation: 'debug', rdpLevel, trustZone, accessDomain }
      : null
  );
  let validatedAccessPolicy = null;
  if (resolvedAccessPolicy !== null && resolvedAccessPolicy !== undefined) {
    const policyCheck = validateStm32U5A5AccessPolicy(resolvedAccessPolicy);
    if (policyCheck.ok !== true) {
      throw openOcdBindingError(policyCheck.error.code, policyCheck.error.reason, policyCheck.error.message, policyCheck.error.details ?? {});
    }
    validatedAccessPolicy = policyCheck.value;
  }
  const isArmTarget = resolvedTargetProfile?.arch === TARGET_PROFILE_ARM_CORTEX_M
    || (isSwdProfile && activeChip === DEBUG_OPENOCD_SWD_TARGET_CHIP);
  if (isSwdProfile && !isArmTarget) {
    throw openOcdBindingError('device/unsupported', 'openocd-target-unsupported',
      `OpenOCD SWD target ${activeChip} has no explicit ARM Cortex-M profile; refusing unknown architecture`, {
        targetChip: activeChip,
        targetProfileRef: resolvedTargetProfile?.profileRef ?? null,
      });
  }
  const targetMemoryRanges = resolvedTargetProfile?.memoryRegions ?? (isArmTarget ? STM32U5A5_MEMORY_REGIONS : undefined);
  const resolvedChipIdentity = isSwdProfile
    ? resolveOpenOcdChipIdentity({ chipIdentity: binding.chipIdentity, profile: binding.profile, targetChip: activeChip })
    : null;
  const versionPolicy = binding.versionPolicy;
  const expectedVersionLabel = versionPolicy?.expected ?? null;
  const faultSnapshotCapabilityOf = (toolVersion = null) => resolveOpenOcdFaultSnapshotCapability({
    profile: binding.profile,
    targetChip: binding.targetChip,
    targetProfileRef: binding.targetProfileRef,
    toolVersion,
  });

  const args = [...prefixArgs, ...buildOpenOcdArgs({
    scriptsDir,
    boardConfig: binding.boardConfig,
    adapterSerial,
    profile: binding.profile,
    transport: binding.transport,
    interfaceConfig: binding.interfaceConfig,
    targetConfig: binding.targetConfig,
  })];
  let child = null;
  let startPromise = null;
  let startupTimer = null;
  let startupSawOutput = false;
  let startupPhaseSeq = 0;
  let exitInfo = null;
  let socket = null;
  let decoder = null;
  let buffer = '';
  let scanCarry = '';
  let startupStartedAt = null;
  let pending = null;
  let closing = false;
  let closePromise = null;
  let opened = false;
  let failed = null;
  let linkFailed = null;
  let targetStateUnknown = false;
  let tclPort = null;
  let signalListeners = 0;
  let timers = 0;
  let queue = Promise.resolve();
  let settleWatchers = new Set();
  const processTree = typeof processTreeFactory === 'function' ? processTreeFactory() : createProcessTreeTracker();
  // 连接期证据窗口：从 spawn 起到第一次可能 halt 目标的命令（halt/capture/step/reset）发出前。
  // 这段窗口内的 halt/Reset cause 才算 connection 证据（兼容晚于 settle 才到的连接期日志）；
  // 进入命令后窗口永久关闭，后续 halt 只记 haltObserved，绝不污染 haltedDuringConnect。
  let connectWindowOpen = false;
  const evidence = {
    toolVersion: null,
    serial: null,
    dpidr: null,
    swdTransport: null,
    dapInfo: null,
    chipIdentity: null,
    targets: [],
    cpu0Examined: false,
    cpu1Examination: 'not-observed',
    // CPU1 日志出现 `Unexpected OCD_ID = 0...` 形态；只作诊断提示依据，不改 cpu1Examination。
    cpu1OcdIdZero: false,
    resetCause: null,
    haltedDuringConnect: false,
    haltedPc: null,
    // 连接期证据窗口关闭之后（如 capture/halt/step/reset 期间或之后）观测到的 CPU0 halt；
    // 只表示“观测到过 halt”，不指认由谁触发，也不参与 open 的 connectionEvidence。
    haltObserved: false,
    haltObservedPc: null,
  };
  // 停止身份台账：从 OpenOCD 日志的 Target halted/Reset cause 行增量解析，用来判断
  // “本次 halt 到底是谁造成的”和“清理前是否仍是同一次停止”，不只比对 halted 布尔值。
  // 明确外部原因（breakpoint/watchpoint/fault/reset）优先于 debug_reason=00000000 默认值；
  // 拆分/跨行/跨分块/乱序日志按同一停止事件关联，冲突/缺失/未知一律不认领。
  const stopLedger = {
    seq: 0,
    last: null,
    resets: 0,
    lastReset: null,
    pendingReason: null,
    lastEvidence: null,
    provisionalSeq: null,
    linesSinceStop: 0,
    logCarry: '',
  };
  const EXTERNAL_STOP_REASONS = new Set(['watchpoint', 'breakpoint', 'fault', 'reset']);

  function stopTokenSnapshot() {
    return {
      seq: stopLedger.seq,
      resets: stopLedger.resets,
      last: stopLedger.last === null ? null : { ...stopLedger.last },
    };
  }

  function reasonFromToken(token) {
    const lower = String(token ?? '').toLowerCase();
    if (lower.includes('watchpoint')) return 'watchpoint';
    if (lower.includes('breakpoint')) return 'breakpoint';
    if (/fault|exception|panic/.test(lower)) return 'fault';
    if (lower.includes('reset')) return 'reset';
    if (lower.includes('debug-request') || lower.includes('debug_request')) return 'debug-request';
    return 'unknown';
  }

  /** 提取一行中的原因证据：明确原因集合 + 通用 debug_reason=00000000 默认标记。 */
  function reasonEvidenceOf(text) {
    const lower = String(text ?? '').toLowerCase();
    const reasons = new Set();
    for (const match of lower.matchAll(/halted due to\s+([a-z0-9_-]+)/g)) {
      reasons.add(reasonFromToken(match[1]));
    }
    if (lower.includes('watchpoint')) reasons.add('watchpoint');
    if (lower.includes('breakpoint')) reasons.add('breakpoint');
    if (/fault|exception|panic/.test(lower)) reasons.add('fault');
    if (lower.includes('reset')) reasons.add('reset');
    if (/debug-request|debug_request/.test(lower)) reasons.add('debug-request');
    const genericDefault = /debug_reason\s*=\s*(?:0x)?0{8}\b/i.test(lower);
    return { reasons, genericDefault };
  }

  function mergeReasonEvidence(...parts) {
    const reasons = new Set();
    let genericDefault = false;
    for (const part of parts) {
      if (part === null || part === undefined) continue;
      for (const reason of part.reasons) reasons.add(reason);
      if (part.genericDefault === true) genericDefault = true;
    }
    return { reasons, genericDefault };
  }

  /** 明确原因优先于通用默认值；多原因冲突/未知原因不认领。 */
  function decideStopReason(evidence) {
    const reasons = [...evidence.reasons];
    if (reasons.length > 1) return { reason: 'conflict', provisional: false };
    if (reasons.length === 1) {
      return reasons[0] === 'unknown'
        ? { reason: 'unknown', provisional: false }
        : { reason: reasons[0], provisional: false };
    }
    if (evidence.genericDefault === true) return { reason: 'debug-request', provisional: true };
    return { reason: 'unknown', provisional: true };
  }

  function observeStopLine(line) {
    if (stopLedger.last !== null) stopLedger.linesSinceStop += 1;
    if (/Reset cause \(|Target reset|reset reason/i.test(line)) {
      stopLedger.resets += 1;
      stopLedger.lastReset = { seq: stopLedger.resets, at: now(), line: line.slice(0, 160) };
      stopLedger.pendingReason = null;
      stopLedger.lastEvidence = null;
      stopLedger.provisionalSeq = null;
      stopLedger.linesSinceStop = 0;
      return;
    }
    if (!/target halted/i.test(line)) {
      // OpenOCD 可能把 "halted due to breakpoint" 与 "Target halted" 分两行打印；
      // 先记下原因文本，供紧接着的停止行归类（不让 debug_reason 默认值掩盖外部停止）。
      if (/halted due to\s+[a-z0-9_-]+/i.test(line)) {
        const evidence = reasonEvidenceOf(line);
        // 乱序到达：停止行先到且原因仅来自默认值/缺失，紧随其后的原因行回填同一事件。
        if (stopLedger.provisionalSeq !== null && stopLedger.last !== null
          && stopLedger.last.seq === stopLedger.provisionalSeq && stopLedger.linesSinceStop <= 1) {
          const merged = mergeReasonEvidence(stopLedger.lastEvidence, evidence);
          const decided = decideStopReason(merged);
          stopLedger.last = { ...stopLedger.last, reason: decided.reason };
          stopLedger.lastEvidence = merged;
          stopLedger.provisionalSeq = decided.provisional ? stopLedger.last.seq : null;
          return;
        }
        stopLedger.pendingReason = stopLedger.pendingReason === null
          ? evidence
          : mergeReasonEvidence(stopLedger.pendingReason, evidence);
      }
      return;
    }
    const lineEvidence = reasonEvidenceOf(line);
    const pending = stopLedger.pendingReason;
    stopLedger.pendingReason = null;
    const merged = mergeReasonEvidence(lineEvidence, pending);
    const decided = decideStopReason(merged);
    const pc = /PC=(0x[0-9a-fA-F]+)/.exec(line)?.[1]?.toLowerCase() ?? null;
    stopLedger.seq += 1;
    stopLedger.last = { seq: stopLedger.seq, reason: decided.reason, pc, at: now(), line: line.slice(0, 160) };
    stopLedger.lastEvidence = merged;
    stopLedger.provisionalSeq = decided.provisional ? stopLedger.seq : null;
    stopLedger.linesSinceStop = 0;
  }

  function observeStopChunk(text) {
    stopLedger.logCarry += text;
    let end = stopLedger.logCarry.indexOf('\n');
    while (end >= 0) {
      const line = stopLedger.logCarry.slice(0, end).replace(/\r$/, '');
      stopLedger.logCarry = stopLedger.logCarry.slice(end + 1);
      observeStopLine(line);
      end = stopLedger.logCarry.indexOf('\n');
    }
    if (stopLedger.logCarry.length > 8192) {
      observeStopLine(stopLedger.logCarry);
      stopLedger.logCarry = '';
    }
  }

  function flushStopCarry() {
    if (stopLedger.logCarry === '') return;
    const line = stopLedger.logCarry.replace(/\r$/, '');
    stopLedger.logCarry = '';
    observeStopLine(line);
  }
  const outTail = createBoundedText(DEBUG_OPENOCD_OUTPUT_TAIL_CHARS);
  const errTail = createBoundedText(DEBUG_OPENOCD_OUTPUT_TAIL_CHARS);
  const counters = {
    starts: 0,
    commands: 0,
    tclResponses: 0,
    lateResponses: 0,
    malformedResponses: 0,
    oversizedResponses: 0,
    timeouts: 0,
    cancels: 0,
    kills: 0,
    spawnErrors: 0,
  };

  const combinedOutput = () => `${outTail.text()}\n${errTail.text()}`;

  function stats() {
    // spawn 失败时 child.pid 可能不存在：不能把它当成"还活着"的进程。
    const alive = child !== null && Number.isInteger(child.pid) && exitInfo === null && child.exitCode === null;
    return {
      processes: alive ? 1 : 0,
      timers,
      listeners: (socket === null ? 0 : 1) + signalListeners,
      pending: pending === null ? 0 : 1,
      pid: child?.pid ?? null,
      tclPort,
      opened,
      closing,
      failed: failed !== null,
      linkFailed,
      targetStateUnknown,
      stopSeq: stopLedger.seq,
      stopResets: stopLedger.resets,
      ...processTree.stats(),
      ...counters,
    };
  }

  function output() {
    return {
      stdout: outTail.text(),
      stderr: errTail.text(),
      stdoutChars: outTail.total(),
      stdoutOmittedChars: outTail.omitted(),
      stderrChars: errTail.total(),
      stderrOmittedChars: errTail.omitted(),
    };
  }

  function diagnostics() {
    return {
      source: DEBUG_OPENOCD_SOURCE,
      command,
      prefixArgs: [...prefixArgs],
      args: [...args],
      scriptsDir,
      boardConfig: binding.boardConfig,
      expectedVersion: expectedVersionLabel,
      allowedVersions: [...versionPolicy.allowedVersions],
      versionPolicy: { ...versionPolicy, allowedVersions: [...versionPolicy.allowedVersions] },
      faultSnapshotCapability: faultSnapshotCapabilityOf(evidence.toolVersion),
      profile: binding.profile,
      transport: binding.transport,
      targetChip: binding.targetChip,
      targetName: binding.targetName,
      targetConfig: binding.targetConfig,
      targetProfileRef: binding.targetProfileRef,
      probeProfileRef: binding.probeProfileRef,
      tclPort,
      pid: child?.pid ?? null,
      evidence: {
        ...evidence,
        targets: [...evidence.targets],
        dapInfo: evidence.dapInfo === null ? null : { ...evidence.dapInfo, components: [...evidence.dapInfo.components] },
        chipIdentity: evidence.chipIdentity === null ? null : { ...evidence.chipIdentity },
        resetCause: evidence.resetCause === null ? null : { ...evidence.resetCause },
      },
      counters: { ...counters },
      stopLedger: stopTokenSnapshot(),
      output: output(),
    };
  }

  function decorate(result, operationId) {
    if (operationId === undefined || operationId === '') return result;
    if (result !== null && typeof result === 'object' && result.ok === false) {
      return {
        ...result,
        error: {
          ...result.error,
          details: { ...(result.error?.details ?? {}), operationId },
        },
      };
    }
    return result;
  }

  function failedFor(operationId) {
    if (failed === null) return failure('device/outcome-unknown', 'OpenOCD 控制链路不可用', { details: { reason: 'tcl-link-failed' } });
    return decorate(failed, operationId);
  }

  function dropTimer(timer) {
    if (timer === null) return null;
    clearTimer(timer);
    timers -= 1;
    return null;
  }

  function settlePending(result) {
    const entry = pending;
    if (entry === null) return false;
    pending = null;
    entry.timer = dropTimer(entry.timer);
    if (entry.listener !== null) {
      entry.signal?.removeEventListener?.('abort', entry.listener);
      entry.listener = null;
      signalListeners -= 1;
    }
    entry.resolve(result);
    return true;
  }

  function destroySocket() {
    for (const notify of settleWatchers) notify();
    if (socket === null) return;
    const target = socket;
    socket = null;
    target.removeAllListeners?.('data');
    target.removeAllListeners?.('error');
    target.removeAllListeners?.('close');
    try {
      target.destroy();
    } catch {
      // 已经关闭。
    }
    buffer = '';
    decoder = null;
  }

  function waitForExit(timeoutMs) {
    if (exitInfo !== null) return Promise.resolve(true);
    if (child === null) return Promise.resolve(true);
    if (!(timeoutMs > 0)) return Promise.resolve(false);
    return new Promise((done) => {
      let settled = false;
      const timer = setTimer(() => finish(false), timeoutMs);
      timers += 1;
      const onExit = () => finish(true);
      function finish(value) {
        if (settled) return;
        settled = true;
        dropTimer(timer);
        child?.removeListener?.('exit', onExit);
        done(value);
      }
      child.once('exit', onExit);
    });
  }

  /** 只回收自己 spawn 的那棵树：Windows 用 Job Object + taskkill /T 兜底（异步执行，不阻塞事件循环），POSIX 用独立进程组。 */
  function runTaskkill(pid) {
    return new Promise((done) => {
      let killer = null;
      try {
        killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          shell: false,
        });
      } catch {
        done(false);
        return;
      }
      let finished = false;
      const finish = (value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        done(value);
      };
      const timer = setTimeout(() => {
        try { killer.kill(); } catch { /* ignore */ }
        finish(false);
      }, 5_000);
      timer.unref?.();
      killer.once('close', () => finish(true));
      killer.once('error', () => finish(false));
    });
  }

  async function forceKill({ rootAlreadyExited = false } = {}) {
    const pid = child?.pid;
    if (!Number.isInteger(pid)) {
      await processTree.disposeHandle();
      return exitInfo !== null;
    }
    counters.kills += 1;
    const rootExitObserved = () => rootAlreadyExited || exitInfo !== null || (typeof child?.exitCode === 'number');
    let knownExited = rootExitObserved();
    if (platform === 'win32') {
      // 先终止 Job 内成员：即使根进程已退出，脱离的孙进程仍在 Job 内会被一并终止。
      await processTree.terminate(1);
      // Job terminate 是异步的，等待期间根进程的 exit 事件可能才到达；spawn taskkill 前复核，
      // 根进程已退出时 taskkill /PID 找不到任何子进程，只会白等一次进程启动；
      // 负载高时这会拖过上层关闭预算，因此仅在根进程仍可能存活时才兜底。
      knownExited = rootExitObserved();
      if (!knownExited) await runTaskkill(pid);
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // 已经退出。
        }
      }
    }
    const rootExited = knownExited ? true : await waitForExit(killWaitMs);
    // 树回收判定：Job 里没有残留活跃进程，且根进程已退出。这样“父先退、孙残留”会被如实报未收干净。
    const deadline = Date.now() + killWaitMs;
    let jobClean = (await processTree.activeProcesses()) === 0;
    while (!jobClean && Date.now() < deadline) {
      await new Promise((done) => { setTimeout(done, 30); });
      jobClean = (await processTree.activeProcesses()) === 0;
    }
    await processTree.disposeHandle();
    return rootExited && jobClean;
  }

  function poison(reason, result = null) {
    if (linkFailed === null) linkFailed = reason;
    const stateChanging = pending !== null && STATE_CHANGING.has(pending.command);
    if (stateChanging) targetStateUnknown = true;
    settlePending(result ?? failure('device/outcome-unknown', `OpenOCD 控制链路已废弃（${reason}）`, {
      details: { reason: 'tcl-link-failed', cause: reason },
    }));
    destroySocket();
    if (!closing) void forceKill();
  }

  /**
   * 增量解析日志并按 open 窗口分段**锁存**证据。
   *
   * 真实 OpenOCD 的顺序是 server_init（Tcl 监听）先于 init/examination，连接期的
   * Target halted / Reset cause 还可能在 targets 回包之后才打印。因此在整个适配器
   * 生命周期持续解析每个输出块（带 4 KiB 行边界），但按连接期证据窗口分段：
   * - `connectWindowOpen === true`（spawn 后至第一次 halt/capture/step/reset 前，或 open 失败/close 前）：
   *   锁存 `haltedDuringConnect/haltedPc/resetCause` 这些**连接期证据**（晚于 settle 才到的连接期
   *   日志仍按 B2 口径锁存到 `diagnostics().evidence`，不改已冻结的 open 快照）；
   * - `connectWindowOpen === false`（进入上述命令或 close/失败后）：halt 只记入
   *   `haltObserved/haltObservedPc`（“窗口关闭后观测到过 halt”，不指认原因），绝不写回
   *   `haltedDuringConnect/haltedPc/resetCause`，避免后续 capture/probe 的 halt 被误说成“连接导致 halt”。
   */
  function applyLogText(text) {
    if (evidence.toolVersion === null) {
      const version = /Open On-Chip Debugger ([^\s(]+)/.exec(text)?.[1] ?? null;
      if (version !== null) evidence.toolVersion = version;
    }
    if (evidence.serial === null) evidence.serial = macMatchOf(text) ?? swdSerialMatchOf(text);
    if (evidence.dpidr === null) evidence.dpidr = swdDpidrMatchOf(text);
    if (evidence.cpu0Examined !== true) {
      evidence.cpu0Examined = /\[esp32s3\.cpu0\] Examination succeed/.test(text);
    }
    if (evidence.cpu1Examination === 'not-observed') {
      if (/\[esp32s3\.cpu1\] Examination succeed/.test(text)) evidence.cpu1Examination = 'succeeded';
      else if (/\[esp32s3\.cpu1\] (?:Examination failed|Unexpected OCD_ID)/.test(text)) evidence.cpu1Examination = 'failed';
    }
    // 必须看到完整字段的终止符（空白/逗号/分号）才判定零值：块尾的 0000 可能只是
    // 00000001 的前半段，不能把块尾当边界锁存。
    if (!evidence.cpu1OcdIdZero && /\[esp32s3\.cpu1\] Unexpected OCD_ID[ \t]*=[ \t]*0+(?=[\s,;])/.test(text)) {
      evidence.cpu1OcdIdZero = true;
    }
    if (connectWindowOpen) {
      if (evidence.haltedDuringConnect !== true) {
        const halted = /\[[^\]\r\n]+\] Target halted[^\r\n]*?PC=(0x[0-9A-Fa-f]+)/.exec(text);
        if (halted !== null) {
          evidence.haltedDuringConnect = true;
          evidence.haltedPc = halted[1].toLowerCase();
        }
      }
      if (evidence.resetCause === null) {
        const reset = /Reset cause \((\d+)\) - \(([^)]*)\)/.exec(text);
        if (reset !== null) evidence.resetCause = { code: Number(reset[1]), text: reset[2].trim() };
      }
    } else if (evidence.haltObserved !== true) {
      const halted = /\[[^\]\r\n]+\] Target halted(?:\s+due to [^,\n]+)?[^\r\n]*?PC=(0x[0-9A-Fa-f]+)/.exec(text);
      if (halted !== null) {
        evidence.haltObserved = true;
        evidence.haltObservedPc = halted[1].toLowerCase();
      }
    }
    return evidence;
  }

  /**
   * 重扫有界尾巴只为拾取启动身份字段（MAC/版本/examination）；halt/reset 按“块首次解析”
   * 落一次，避免把 open 之前打印的 halt 在窗口关闭后被尾巴重扫成 haltObserved。
   */
  function scanIdentityTail() {
    const tail = combinedOutput();
    if (evidence.toolVersion === null) {
      evidence.toolVersion = /Open On-Chip Debugger ([^\s(]+)/.exec(tail)?.[1] ?? null;
    }
    if (evidence.serial === null) evidence.serial = macMatchOf(tail) ?? swdSerialMatchOf(tail);
    if (evidence.dpidr === null) evidence.dpidr = swdDpidrMatchOf(tail);
    if (evidence.cpu0Examined !== true) {
      evidence.cpu0Examined = /\[esp32s3\.cpu0\] Examination succeed/.test(tail);
    }
    return evidence;
  }

  function finishStartup(result) {
    if (startPromise === null) return;
    const resolveStart = startPromise.resolve;
    if (resolveStart === null) return;
    startPromise.resolve = null;
    startupTimer = dropTimer(startupTimer);
    if (result.ok !== true) {
      failed = result;
      void forceKill();
    }
    resolveStart(result);
  }

  function armStartupTimer(delayMs, stage) {
    startupTimer = dropTimer(startupTimer);
    startupPhaseSeq += 1;
    const seq = startupPhaseSeq;
    startupTimer = setTimer(() => onStartupTimeout(seq, stage, delayMs), delayMs);
    timers += 1;
  }

  function onStartupTimeout(seq, stage, budgetMs) {
    // 已清除/已切换到新阶段的旧计时器回调一律忽略，不得结算当前阶段。
    if (seq !== startupPhaseSeq || startupTimer === null) return;
    startupTimer = null;
    timers -= 1;
    // 期限到达时管道里可能已有尚未派发的输出（事件循环被占用时 timers 会先于 poll 运行）；
    // 先让这一轮事件循环读走已到达的输出，首块输出到达会重新开启证据期限，再按最新证据判定。
    setImmediate(() => {
      if (startPromise === null || startPromise.resolve === null) return;
      // 延后裁决期间阶段可能已切换（首块输出到达）：旧阶段的到期回调绝不能误结算新阶段。
      if (seq !== startupPhaseSeq || startupTimer !== null) return;
      // 端口/版本/串口都到齐但 examination 没到，才归 cpu0-not-examined；否则仍是端口超时。
      // 诊断按实际触发的阶段报告生效预算（launch 为无输出兜底预算，evidence 为 startupTimeoutMs）。
      let result;
      if (tclPort === null) {
        result = failure('device/outcome-unknown', 'OpenOCD 未在期限内公布 Tcl 控制口', {
          details: { reason: 'tcl-port-timeout', stage, timeoutMs: budgetMs },
        });
      } else if (evidence.serial === null) {
        result = failure('device/outcome-unknown', isSwdProfile ? 'OpenOCD 未在期限内给出探针序列号' : 'OpenOCD 未在期限内给出设备 MAC', {
          details: { reason: 'identity-missing', stage, timeoutMs: budgetMs, tclPort },
        });
      } else if (isSwdProfile && evidence.dpidr === null) {
        result = failure('device/outcome-unknown', 'OpenOCD 未在期限内给出 SWD DPIDR', {
          details: { reason: 'swd-dpidr-missing', stage, timeoutMs: budgetMs, tclPort },
        });
      } else if (isSwdProfile) {
        result = failure('device/target-absent', 'OpenOCD 未在期限内完成 SWD 目标识别', {
          details: { reason: 'swd-target-not-ready', stage, timeoutMs: budgetMs, tclPort },
        });
      } else {
        result = failure('device/target-absent', 'OpenOCD 未在期限内完成 CPU0 examination', {
          details: {
            reason: 'cpu0-not-examined',
            stage,
            timeoutMs: budgetMs,
            tclPort,
            cpu1: evidence.cpu1Examination,
          },
        });
      }
      finishStartup(result);
    });
  }

  function onOutput(chunk, tail) {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    tail.push(text);
    observeStopChunk(text);
    // 整个生命周期持续增量解析；4 KiB carry 处理行被 chunk 切断的情况。
    const scanText = scanCarry + text;
    scanCarry = scanText.slice(-4096);
    applyLogText(scanText);
    if (startPromise !== null && startPromise.resolve !== null && !startupSawOutput) {
      // 首块输出证明工具进程已真正开始运行：启动证据期限从此刻起算，
      // 进程/运行时加载与调度耗时不再占用 OpenOCD 的启动证据预算。
      startupSawOutput = true;
      armStartupTimer(startupTimeoutMs, 'evidence');
    }
    for (const notify of settleWatchers) notify();
    if (startPromise !== null && startPromise.resolve !== null
      && expectedSerial !== null && evidence.serial !== null
      && evidence.serial.toLowerCase() !== expectedSerial.trim().toLowerCase()) {
      finishStartup(failure('device/target-absent', `OpenOCD 连到的探针序列 ${evidence.serial} 与预绑定 ${expectedSerial} 不一致`, {
        details: { reason: 'probe-serial-mismatch', expected: expectedSerial, actual: evidence.serial },
      }));
      return;
    }
    if (startPromise === null || startPromise.resolve === null) return;
    const textAll = combinedOutput();
    if (/couldn't bind tcp server|Address already in use|bind.*failed/i.test(textAll)) {
      finishStartup(classifyStartupFailure(textAll, null));
      return;
    }
    if (evidence.toolVersion !== null && !openOcdVersionAllowed(versionPolicy, evidence.toolVersion)) {
      finishStartup(failure('device/unsupported', `OpenOCD 版本不符：期望 ${versionPolicy.allowedVersions.join(' / ')}，实际 ${evidence.toolVersion}`, {
        details: {
          reason: 'tool-version-mismatch',
          expected: expectedVersionLabel,
          expectedVersions: [...versionPolicy.allowedVersions],
          actual: evidence.toolVersion,
          versionPolicy: { ...versionPolicy, allowedVersions: [...versionPolicy.allowedVersions] },
          faultSnapshotCapability: faultSnapshotCapabilityOf(evidence.toolVersion),
        },
      }));
      return;
    }
    if (tclPort === null) {
      const port = /Listening on port (\d+) for tcl connections/.exec(textAll)?.[1];
      if (port !== undefined) {
        const number = Number(port);
        if (Number.isInteger(number) && number > 0 && number < 65_536) tclPort = number;
      }
    }
    // B1：真实 OpenOCD 的 Tcl 监听先于 init/examination；只看到端口和版本不能算启动完成。
    // SWD profile 以探针序列号 + SWD DPIDR 作为启动身份证据（非 ESP examination）。
    const startupIdentityReady = evidence.serial !== null
      && (isSwdProfile ? evidence.dpidr !== null : evidence.cpu0Examined === true);
    if (tclPort !== null && startupIdentityReady && evidence.toolVersion === null) {
      finishStartup(failure('device/unsupported', 'OpenOCD 已建立控制口与目标身份证据，但日志缺少工具版本，无法验证版本能力矩阵', {
        details: {
          reason: 'tool-version-missing',
          expected: expectedVersionLabel,
          expectedVersions: [...versionPolicy.allowedVersions],
          faultSnapshotCapability: faultSnapshotCapabilityOf(null),
        },
      }));
      return;
    }
    if (tclPort !== null && evidence.toolVersion !== null && startupIdentityReady) {
      finishStartup({
        ok: true,
        value: {
          pid: child?.pid ?? null,
          tclPort,
          toolVersion: evidence.toolVersion,
          startupWaitMs: startupStartedAt === null ? null : now() - startupStartedAt,
        },
      });
      return;
    }
    if (/no device found|unable to open.*(?:device|libusb)|LIBUSB_ERROR|Failed to open.*device/i.test(textAll)) {
      finishStartup(classifyStartupFailure(textAll, null));
    }
  }

  function start() {
    if (closing) return Promise.resolve(failure('session/closed', 'OpenOCD 适配器已关闭', { details: { reason: 'adapter-closed' } }));
    if (startPromise !== null) return startPromise.promise;
    counters.starts += 1;
    startupStartedAt = now();
    startupSawOutput = false;
    const holder = { resolve: null, promise: null };
    holder.promise = new Promise((resolveStart) => { holder.resolve = resolveStart; });
    startPromise = holder;
    // 无输出兜底按默认启动上限计，不把进程启动/调度慢归进工具启动证据期限；
    // 首块输出到达后立即转为 startupTimeoutMs。
    armStartupTimer(Math.max(startupTimeoutMs, DEBUG_OPENOCD_STARTUP_TIMEOUT_MS), 'launch');
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        detached: platform !== 'win32',
      });
      if (Number.isInteger(child?.pid)) void processTree.createForPid(child.pid);
    } catch (error) {
      counters.spawnErrors += 1;
      finishStartup(failure('device/unsupported', `OpenOCD 无法启动：${error?.message ?? error}`, {
        details: { reason: error?.code === 'ENOENT' ? 'tool-missing' : 'tool-start-failed' },
      }));
      return startPromise.promise;
    }
    child.stdout?.on('data', (chunk) => onOutput(chunk, outTail));
    child.stderr?.on('data', (chunk) => onOutput(chunk, errTail));
    child.once('close', () => flushStopCarry());
    child.once('error', (error) => {
      counters.spawnErrors += 1;
      // N2：spawn 的异步 error（ENOENT/EACCES 等）之后不会再有 exit；视为已退出，
      // 否则 close() 会误报 process-kill-timeout、服务误报"需重启 Host"。
      exitInfo = exitInfo ?? { code: null, signal: null, spawnError: error?.code ?? null };
      const missing = error?.code === 'ENOENT';
      finishStartup(failure(missing ? 'device/unsupported' : 'device/outcome-unknown', `OpenOCD 启动失败：${error?.message ?? error}`, {
        details: { reason: missing ? 'tool-missing' : 'tool-start-failed', cause: error?.code ?? null },
      }));
    });
    child.once('exit', (code, signal) => {
      exitInfo = { code: Number.isInteger(code) ? code : null, signal: signal ?? null };
      if (startPromise !== null && startPromise.resolve !== null) {
        scanIdentityTail();
        const textAll = combinedOutput();
        let result;
        if (tclPort !== null && evidence.serial !== null && evidence.cpu0Examined !== true) {
          result = failure('device/target-absent', 'OpenOCD 在 CPU0 examination 前退出', {
            details: { reason: 'cpu0-not-examined', exitCode: exitInfo.code, tclPort },
          });
        } else {
          result = classifyStartupFailure(textAll, exitInfo.code);
        }
        finishStartup(result);
      }
      if (!closing && failed === null) {
        const crash = failure('device/outcome-unknown', 'OpenOCD 进程已退出', {
          details: { reason: 'tool-crashed', exitCode: exitInfo.code, signal: exitInfo.signal },
        });
        failed = crash;
        if (pending !== null && STATE_CHANGING.has(pending.command)) targetStateUnknown = true;
        settlePending(crash);
        destroySocket();
      }
      for (const notify of settleWatchers) notify();
    });
    return startPromise.promise;
  }

  function onSocketData(chunk) {
    if (linkFailed !== null) {
      counters.lateResponses += 1;
      return;
    }
    // decoder 在连接建立时创建；连接销毁后迟到的 data 不再解析。
    if (decoder === null) return;
    decoder ??= new StringDecoder('utf8');
    const text = decoder.write(chunk);
    if (text === '') return;
    buffer += text;
    if (Buffer.byteLength(buffer, 'utf8') > responseLimitBytes) {
      counters.oversizedResponses += 1;
      if (pending !== null && STATE_CHANGING.has(pending.command)) targetStateUnknown = true;
      settlePending(failure('device/unsupported', 'OpenOCD 响应超过单帧上限', {
        details: { reason: 'tcl-response-too-large', limitBytes: responseLimitBytes },
      }));
      poison('tcl-response-too-large');
      return;
    }
    let end = buffer.indexOf(DEBUG_OPENOCD_FRAME);
    while (end >= 0) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (pending === null) {
        counters.lateResponses += 1;
      } else {
        counters.tclResponses += 1;
        const entry = pending;
        if (raw.startsWith(TCL_OK)) {
          settlePending({ ok: true, value: raw.slice(TCL_OK.length) });
        } else if (raw.startsWith(TCL_ERR)) {
          settlePending(tclFailureOf(raw.slice(TCL_ERR.length), entry.command, entry.operationId));
        } else {
          counters.malformedResponses += 1;
          if (STATE_CHANGING.has(entry.command)) targetStateUnknown = true;
          settlePending(failure('device/outcome-unknown', 'OpenOCD 响应无法识别', {
            details: { reason: 'tcl-unexpected-response', response: raw.slice(0, 512) },
          }));
          poison('tcl-unexpected-response');
          return;
        }
      }
      end = buffer.indexOf(DEBUG_OPENOCD_FRAME);
    }
  }

  function onSocketFailure(error) {
    if (closing || linkFailed !== null) return;
    if (pending !== null && STATE_CHANGING.has(pending.command)) targetStateUnknown = true;
    const cause = typeof error?.code === 'string' ? error.code : (error?.message ?? 'socket-error');
    poison('tcl-link-closed', failure('device/outcome-unknown', 'OpenOCD Tcl 连接已断开', {
      details: { reason: 'tcl-link-closed', cause },
    }));
  }

  function connectTcl(port, signal) {
    if (signal?.aborted === true) return Promise.resolve(cancelledResult({ reason: 'caller' }));
    return new Promise((done) => {
      let settled = false;
      const target = netConnect({ host: '127.0.0.1', port });
      let timer = setTimer(() => finish(failure('device/outcome-unknown', '连接 OpenOCD Tcl 控制口超时', {
        details: { reason: 'tcl-connect-timeout', host: '127.0.0.1', port },
      })), connectTimeoutMs);
      timers += 1;
      function finish(result) {
        if (settled) return;
        settled = true;
        timer = dropTimer(timer);
        target.removeListener('connect', onConnect);
        target.removeListener('error', onError);
        if (result.ok !== true) {
          try { target.destroy(); } catch { /* closed */ }
        }
        done(result);
      }
      function onConnect() {
        socket = target;
        decoder = new StringDecoder('utf8');
        target.setNoDelay?.(true);
        target.on('data', onSocketData);
        target.on('error', onSocketFailure);
        target.on('close', () => onSocketFailure());
        finish({ ok: true, value: { host: '127.0.0.1', port } });
      }
      function onError(error) {
        finish(failure('device/outcome-unknown', '连接 OpenOCD Tcl 控制口失败', {
          details: {
            reason: error?.code === 'ECONNREFUSED' ? 'tcl-connect-refused' : 'tcl-connect-failed',
            host: '127.0.0.1',
            port,
            cause: error?.code ?? null,
          },
        }));
      }
      target.once('connect', onConnect);
      target.once('error', onError);
    });
  }

  function sendCommand(command, { operationId = undefined, signal = null, timeoutMs = requestTimeoutMs } = {}) {
    return new Promise((done) => {
      if (failed !== null) {
        done(failedFor(operationId));
        return;
      }
      if (socket === null) {
        done(failure('device/outcome-unknown', 'OpenOCD Tcl 连接不可用', {
          details: { reason: 'tcl-link-closed', ...typeof operationId === 'string' ? { operationId } : {} },
        }));
        return;
      }
      if (signal?.aborted === true) {
        done(cancelledResult({ operationId: typeof operationId === 'string' ? operationId : undefined, reason: 'caller' }));
        return;
      }
      counters.commands += 1;
      const entry = {
        command,
        operationId: typeof operationId === 'string' ? operationId : undefined,
        signal,
        timer: null,
        listener: null,
        resolve: done,
      };
      pending = entry;
      const limit = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : requestTimeoutMs;
      entry.timer = setTimer(() => {
        entry.timer = null;
        timers -= 1;
        if (pending !== entry) return;
        counters.timeouts += 1;
        if (STATE_CHANGING.has(command)) targetStateUnknown = true;
        settlePending(deadlineExceededResult({
          operationId: entry.operationId,
        }));
        poison('tcl-command-timeout');
      }, limit);
      timers += 1;
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
        entry.listener = () => {
          if (pending !== entry) return;
          counters.cancels += 1;
          if (STATE_CHANGING.has(command)) targetStateUnknown = true;
          settlePending(cancelledResult({ operationId: entry.operationId, reason: 'caller' }));
          poison('tcl-command-cancelled');
        };
        signal.addEventListener('abort', entry.listener, { once: true });
        signalListeners += 1;
      }
      try {
        socket.write(`${tclScriptFor(command)}${DEBUG_OPENOCD_FRAME}`);
      } catch (error) {
        settlePending(failure('device/outcome-unknown', `OpenOCD 命令写入失败：${error?.message ?? error}`, {
          details: { reason: 'tcl-write-failed' },
        }));
        poison('tcl-write-failed');
      }
    });
  }

  function scanEvidenceOrFailure() {
    scanIdentityTail();
    if (!evidence.cpu0Examined) {
      return failure('device/target-absent', 'OpenOCD 未能完成 CPU0 的 examination', {
        details: { reason: 'cpu0-not-examined', cpu1: evidence.cpu1Examination },
      });
    }
    if (evidence.serial === null) {
      return failure('device/outcome-unknown', 'OpenOCD 日志里没有可用的设备 MAC', {
        details: { reason: 'identity-missing', toolVersion: evidence.toolVersion },
      });
    }
    return null;
  }

  function connectionEvidenceComplete() {
    return evidence.haltedDuringConnect === true && evidence.resetCause !== null;
  }

  function connectionEvidenceSnapshot() {
    return {
      cpu0Examined: evidence.cpu0Examined,
      cpu1Examination: evidence.cpu1Examination,
      haltedDuringConnect: evidence.haltedDuringConnect,
      haltedPc: evidence.haltedPc,
      resetCause: evidence.resetCause === null ? null : { ...evidence.resetCause },
    };
  }

  /**
   * open 未成功（或返回前死亡/取消）的统一失败出口：关闭 open 证据窗口、回收进程与 socket。
   * 进程已退出时 closeImpl 的 forceKill 直接返回，不会误报 kill 超时。
   */
  async function failOpen(result, operationId) {
    connectWindowOpen = false;
    const decorated = decorate(result, operationId);
    await closeNow();
    return decorated;
  }

  /**
   * R1：工具进程退出（failed/exitInfo）或 Tcl 链路断开（linkFailed/socket 已销毁）时
   * 返回既有 `device/outcome-unknown{tool-crashed|tcl-link-closed}`；存活且链路在则 null。
   */
  function livenessFailure(operationId, { requireSocket = true } = {}) {
    const died = exitInfo !== null || failed !== null;
    const linkDown = linkFailed !== null || (requireSocket && socket === null);
    if (!died && !linkDown) return null;
    // 进程崩溃时 OS 常先投递 Tcl socket close、几毫秒后才投递 child exit；最终分类时以进程退出优先。
    const reason = died ? 'tool-crashed' : (linkFailed ?? 'tcl-link-closed');
    return failure('device/outcome-unknown', died ? 'OpenOCD 在 open 完成前已退出' : 'OpenOCD Tcl 链路在 open 完成前已断开', {
      details: {
        reason,
        ...(exitInfo !== null ? { exitCode: exitInfo.code, signal: exitInfo.signal } : {}),
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    });
  }

  /**
   * settle 因死亡/断链提前结束时，给 child `exit` 事件最多 250ms 到达窗口：
   * 进程真退了报 `tool-crashed`，只是 Tcl 链路断了（进程仍活）则报 `tcl-link-closed`。
   */
  async function classifyLinkDeath(result, operationId) {
    if (result.failure !== null && result.failure.error?.details?.reason !== 'tool-crashed') {
      const started = now();
      while (exitInfo === null && failed === null && now() - started < 250) {
        await new Promise((done) => { setTimer(done, 20); });
      }
      result.failure = livenessFailure(operationId);
    }
    return result;
  }

  /**
   * 连接期日志（halt/Reset cause）在 targets 回包之后可能晚到；在 open 返回前做一个
   * 有界 settle，看到两条都到就提前结束，否则最多等 connectionLogSettleMs。
   *
   * R1：settle 期间在 tick/finish 与事件唤醒（日志/socket/进程退出）时检查
   * `failed/exitInfo/linkFailed/socket`，一旦工具或链路死亡立即提前结束；调用方据
   * `failure` 返回失败并走清理，绝不返回 `ok:true`。
   */
  function waitConnectionLogs(signal, operationId) {
    const initialProblem = livenessFailure(operationId);
    if (initialProblem !== null) {
      return Promise.resolve({ observed: connectionEvidenceComplete(), waitedMs: 0, failure: initialProblem });
    }
    if (connectionLogSettleMs <= 0) {
      return Promise.resolve({ observed: connectionEvidenceComplete(), waitedMs: 0, failure: null });
    }
    return new Promise((done) => {
      const startedAt = now();
      let settled = false;
      let timer = null;
      let listener = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        timer = dropTimer(timer);
        settleWatchers.delete(check);
        if (listener !== null) {
          signal?.removeEventListener?.('abort', listener);
          listener = null;
          signalListeners -= 1;
        }
        done({
          observed: connectionEvidenceComplete(),
          waitedMs: now() - startedAt,
          failure: livenessFailure(operationId),
        });
      };
      const tick = () => {
        timer = null;
        timers -= 1;
        if (livenessFailure(operationId) !== null || connectionEvidenceComplete() || now() - startedAt >= connectionLogSettleMs || signal?.aborted === true) {
          finish();
          return;
        }
        timer = setTimer(tick, 25);
        timers += 1;
      };
      function check() {
        if (settled) return;
        if (livenessFailure(operationId) !== null) finish();
      }
      settleWatchers.add(check);
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
        listener = () => finish();
        signal.addEventListener('abort', listener, { once: true });
        signalListeners += 1;
      }
      timer = setTimer(tick, 25);
      timers += 1;
    });
  }

  /** 启动/连接阶段也要能取消：调用方 signal 一到就杀自己 spawn 的树，不等启动超时。 */
  function waitWithSignal(promise, signal, operationId) {
    if (signal === null || signal === undefined || typeof signal.addEventListener !== 'function') return promise;
    if (signal.aborted === true) return Promise.resolve(cancelledResult({ operationId, reason: 'caller' }));
    return new Promise((done) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.('abort', onAbort);
        signalListeners -= 1;
        done(result);
      };
      const onAbort = () => finish(cancelledResult({ operationId, reason: 'caller' }));
      signal.addEventListener('abort', onAbort, { once: true });
      signalListeners += 1;
      promise.then(finish, (error) => finish(failure('device/outcome-unknown', 'OpenOCD 适配器异常结束', {
        details: { reason: 'adapter-threw', cause: error instanceof Error ? error.name : 'unknown' },
      })));
    });
  }

  async function openSwdImpl({ operationId, signal, timeoutMs }) {
    const transportReply = await sendCommand('transport select', { operationId, signal, timeoutMs });
    if (transportReply.ok !== true) return failOpen(transportReply, operationId);
    const selectedTransport = String(transportReply.value ?? '').trim().toLowerCase();
    if (selectedTransport !== DEBUG_OPENOCD_SWD_TRANSPORT) {
      return failOpen(failure('device/target-absent', 'OpenOCD 未选中 SWD 传输', {
        details: {
          reason: 'swd-not-selected',
          expectedTransport: DEBUG_OPENOCD_SWD_TRANSPORT,
          actualTransport: selectedTransport,
          ...typeof operationId === 'string' ? { operationId } : {},
        },
      }), operationId);
    }
    evidence.swdTransport = selectedTransport;
    const targetsReply = await sendCommand('targets', { operationId, signal, timeoutMs });
    if (targetsReply.ok !== true) return failOpen(targetsReply, operationId);
    const parsedTargets = parseTargetsOutput(targetsReply.value);
    evidence.targets = [...parsedTargets.names];
    const matches = parsedTargets.names.filter((name) => name === activeTarget);
    if (matches.length === 0) {
      return failOpen(failure('device/target-absent', `OpenOCD 未列出预期 SWD 目标 ${activeTarget}`, {
        details: { reason: 'target-not-found', expectedTarget: activeTarget, targets: [...parsedTargets.names] },
      }), operationId);
    }
    if (matches.length > 1) {
      return failOpen(failure('device/target-absent', `OpenOCD 目标 ${activeTarget} 不唯一，拒绝猜选`, {
        details: { reason: 'target-ambiguous', expectedTarget: activeTarget, targets: [...parsedTargets.names] },
      }), operationId);
    }
    scanIdentityTail();
    if (evidence.serial === null) {
      return failOpen(failure('device/target-absent', 'OpenOCD 未报告探针序列号，无法绑定 SWD 探针', {
        details: { reason: 'probe-serial-missing' },
      }), operationId);
    }
    if (expectedSerial !== null && evidence.serial.toLowerCase() !== expectedSerial.trim().toLowerCase()) {
      return failOpen(failure('device/target-absent', '打开到的探针身份与预绑定不一致', {
        details: { reason: 'probe-serial-mismatch', expected: expectedSerial, actual: evidence.serial },
      }), operationId);
    }
    if (evidence.dpidr === null) {
      return failOpen(failure('device/target-absent', 'OpenOCD 未报告 SWD DPIDR，无法确认目标', {
        details: { reason: 'swd-dpidr-missing' },
      }), operationId);
    }
    if (resolvedChipIdentity === null) {
      return failOpen(failure('device/unverified', 'SWD 自定义目标缺少可核验的硬件芯片标识描述，拒绝继续', {
        details: {
          reason: 'chip-identity-unconfigured',
          targetChip: activeChip,
          targetName: activeTarget,
        },
      }), operationId);
    }
    const selected = await sendCommand(`targets ${activeTarget}`, { operationId, signal, timeoutMs });
    if (selected.ok !== true) return failOpen(selected, operationId);
    // 真实 OpenOCD 的 `dap info` 默认读取“当前选中目标”的 AP/ROM table，必须在选中目标后查询。
    const dapReply = await sendCommand('dap info', { operationId, signal, timeoutMs });
    if (dapReply.ok !== true) return failOpen(dapReply, operationId);
    const dapInfo = parseDapInfoOutput(dapReply.value);
    evidence.dapInfo = dapInfo;
    if (!dapInfo.recognized) {
      return failOpen(failure('device/unverified', 'OpenOCD dap info 未返回可识别的 AP/ROM 证据，无法确认目标', {
        details: {
          reason: 'swd-dap-info-unrecognized',
          target: activeTarget,
          expectedRegister: resolvedChipIdentity.register,
        },
      }), operationId);
    }
    // 独立硬件识别：通过目标内存读取芯片标识寄存器（STM32F4 为 DBGMCU_IDCODE），
    // 用实际读到的值映射观测芯片；不拿构造配置里的 targetChip 自证。
    const identityRegister = resolvedChipIdentity.register;
    const identityReply = await sendCommand(`read_memory ${identityRegister} 32 1`, { operationId, signal, timeoutMs });
    if (identityReply.ok !== true) {
      const tclError = identityReply.error?.details?.tclError
        ?? identityReply.error?.message
        ?? '';
      return failOpen(failure('device/unverified', '无法读取 SWD 目标硬件芯片标识，证据不足，拒绝继续', {
        details: {
          reason: 'chip-identity-read-failed',
          source: resolvedChipIdentity.source,
          register: identityRegister,
          target: activeTarget,
          tclError: String(tclError).slice(0, 512),
        },
      }), operationId);
    }
    const chipIdentity = parseSwdChipIdentity(identityReply.value, resolvedChipIdentity, { expectedChip: activeChip });
    if (!chipIdentity.ok) return failOpen(chipIdentity.failure, operationId);
    evidence.chipIdentity = chipIdentity.value;
    let targetIdentity = { ...chipIdentity.value };
    let targetDeviceId = `${chipIdentity.value.chip}:${evidence.serial}`;
    let endpointLocator = `swd://${evidence.serial}`;
    let securityState = null;
    if (chipIdentity.value.chip === TARGET_PROFILE_STM32U5A5) {
      const optrReply = await sendCommand(`read_memory ${STM32U5A5_FLASH_OPTR_REGISTER} 32 1`, { operationId, signal, timeoutMs });
      if (optrReply.ok !== true) {
        return failOpen(failure('device/unverified', '无法读取 STM32U5A5 FLASH_OPTR 安全状态，拒绝继续', {
          details: {
            reason: 'security-state-read-failed',
            register: STM32U5A5_FLASH_OPTR_REGISTER,
            tclError: String(optrReply.error?.details?.tclError ?? optrReply.error?.message ?? '').slice(0, 512),
          },
        }), operationId);
      }
      const optr = parseSingleMemoryWord(optrReply.value);
      if (optr === null) {
        return failOpen(failure('device/unverified', 'STM32U5A5 FLASH_OPTR 返回值畸形，无法确认安全状态', {
          details: { reason: 'security-state-malformed', register: STM32U5A5_FLASH_OPTR_REGISTER },
        }), operationId);
      }
      const hardwareRdp = rdpLevelFromFlashOptr(optr);
      if (hardwareRdp === null) {
        return failOpen(failure('target/access-denied', 'STM32U5A5 FLASH_OPTR.RDP 编码非法或未知，拒绝继续', {
          details: {
            reason: 'rdp-level-invalid',
            register: STM32U5A5_FLASH_OPTR_REGISTER,
            optr: canonicalHexWord(optr),
            rdpByte: `0x${(optr & 0xff).toString(16).padStart(2, '0')}`,
          },
        }), operationId);
      }
      const hardwareTrustZone = ((optr >>> 31) & 1) === 1;
      if (validatedAccessPolicy !== null) {
        if (validatedAccessPolicy.rdpLevel !== hardwareRdp || validatedAccessPolicy.trustZoneEnabled !== hardwareTrustZone) {
          return failOpen(failure('target/access-denied', 'STM32U5A5 调用方安全策略与硬件 OPTR 状态不一致，拒绝继续', {
            details: {
              reason: 'security-policy-hardware-mismatch',
              policyRdpLevel: validatedAccessPolicy.rdpLevel,
              hardwareRdpLevel: hardwareRdp,
              policyTrustZone: validatedAccessPolicy.trustZoneEnabled,
              hardwareTrustZone,
            },
          }), operationId);
        }
      }
      const policyInput = validatedAccessPolicy === null
        ? {
          operation: 'debug',
          rdpLevel: hardwareRdp,
          trustZone: hardwareTrustZone,
          ...(hardwareTrustZone ? {} : { accessDomain: 'secure' }),
        }
        : {
          operation: validatedAccessPolicy.operation,
          rdpLevel: validatedAccessPolicy.rdpLevel,
          trustZone: validatedAccessPolicy.trustZoneEnabled,
          accessDomain: validatedAccessPolicy.accessDomain,
          allowRdp1Regression: validatedAccessPolicy.allowRdp1Regression,
        };
      const policyCheck = validateStm32U5A5AccessPolicy(policyInput);
      if (policyCheck.ok !== true) {
        return failOpen(failure(policyCheck.error.code, policyCheck.error.message, {
          details: { ...(policyCheck.error.details ?? {}), hardwareOptr: canonicalHexWord(optr) },
        }), operationId);
      }
      const uidReply = await sendCommand(`read_memory ${STM32U5A5_UID_REGISTER} 32 ${STM32U5A5_UID_WIDTH / 4}`, { operationId, signal, timeoutMs });
      if (uidReply.ok !== true) {
        return failOpen(failure('device/unverified', '无法读取 STM32U5A5 96-bit 目标 UID，拒绝继续', {
          details: {
            reason: 'target-uid-read-failed',
            register: STM32U5A5_UID_REGISTER,
            tclError: String(uidReply.error?.details?.tclError ?? uidReply.error?.message ?? '').slice(0, 512),
          },
        }), operationId);
      }
      const uidWords = parseMemoryWords(uidReply.value, STM32U5A5_UID_WIDTH);
      if (uidWords === null || uidWords.length !== STM32U5A5_UID_WIDTH / 4) {
        return failOpen(failure('device/unverified', 'STM32U5A5 目标 UID 返回值不完整或包含多余词，拒绝继续', {
          details: { reason: 'target-uid-malformed', register: STM32U5A5_UID_REGISTER },
        }), operationId);
      }
      const uid = uidHexOfWords(uidWords);
      if (uid === null || !/^[0-9A-F]{24}$/.test(uid) || /^0+$/.test(uid)) {
        return failOpen(failure('device/unverified', 'STM32U5A5 目标 UID 无效，无法建立唯一目标身份', {
          details: { reason: 'target-uid-invalid', register: STM32U5A5_UID_REGISTER },
        }), operationId);
      }
      // 访问域必须实际作用于 OpenOCD AP 选择：TrustZone 开启时显式选择
      // secure(AP0) / non-secure(AP1) 访问端口；命令失败即 fail-closed。
      const selectedAccessDomain = policyCheck.value.accessDomain;
      const selectedAccessPort = selectedAccessDomain === 'non-secure' ? 1 : 0;
      let apSelectionCommand = null;
      if (hardwareTrustZone) {
        apSelectionCommand = `dap apsel ${selectedAccessPort}`;
        const apselReply = await sendCommand(apSelectionCommand, { operationId, signal, timeoutMs });
        if (apselReply.ok !== true) {
          return failOpen(failure('device/unsupported', 'OpenOCD 无法选择请求的 TrustZone 访问端口，拒绝继续', {
            details: {
              reason: 'access-domain-ap-select-failed',
              accessDomain: selectedAccessDomain,
              accessPort: selectedAccessPort,
              command: apSelectionCommand,
              tclError: String(apselReply.error?.details?.tclError ?? apselReply.error?.message ?? '').slice(0, 256),
            },
          }), operationId);
        }
      }
      evidence.apSelection = Object.freeze({
        accessDomain: selectedAccessDomain,
        accessPort: selectedAccessPort,
        command: apSelectionCommand,
      });
      const rawEvidence = {
        source: STM32U5_SECURITY_EVIDENCE_SOURCE,
        optrRegister: STM32U5A5_FLASH_OPTR_REGISTER,
        optr: canonicalHexWord(optr),
        devIdRegister: identityRegister,
        devIdRaw: chipIdentity.value.rawValue,
        uid,
        probeSerial: evidence.serial,
      };
      const derivedSecurity = deriveStm32U5SecurityFromEvidence(rawEvidence);
      if (derivedSecurity === null
        || derivedSecurity.rdpLevel !== hardwareRdp
        || derivedSecurity.trustZone !== hardwareTrustZone) {
        return failOpen(failure('device/unverified', 'STM32U5A5 原始安全证据无法一致派生 RDP/TZ 状态，拒绝继续', {
          details: { reason: 'security-evidence-invalid', register: STM32U5A5_FLASH_OPTR_REGISTER },
        }), operationId);
      }
      securityState = Object.freeze({
        register: STM32U5A5_FLASH_OPTR_REGISTER,
        optr: derivedSecurity.optr,
        rdpByte: derivedSecurity.rdpByte,
        rdpLevel: derivedSecurity.rdpLevel,
        trustZone: derivedSecurity.trustZone,
        accessDomain: selectedAccessDomain,
        accessPort: selectedAccessPort,
        apSelectionCommand,
        rawEvidence: derivedSecurity.rawEvidence,
        evidenceDigest: derivedSecurity.evidenceDigest,
        policy: { ...policyCheck.value },
      });
      targetDeviceId = `${TARGET_PROFILE_STM32U5A5}:${uid}`;
      endpointLocator = `swd://target/${uid}`;
      targetIdentity = {
        ...chipIdentity.value,
        devId: STM32U5A5_DEV_ID,
        devIdHex: STM32U5A5_DEV_ID_HEX,
        uid,
        uidWords: [...uidWords],
        uidRegister: STM32U5A5_UID_REGISTER,
        deviceId: targetDeviceId,
      };
    }
    const stateReply = await targetStateOf({ operationId, signal, timeoutMs });
    if (stateReply.ok !== true) return failOpen(stateReply.reply, operationId);
    const problem = livenessFailure(operationId);
    if (problem !== null) return failOpen(problem, operationId);
    if (signal?.aborted === true) return failOpen(cancelledResult({ operationId, reason: 'caller' }), undefined);
    opened = true;
    return {
      ok: true,
      value: {
        source: DEBUG_OPENOCD_SOURCE,
        profile,
        transport: DEBUG_OPENOCD_SWD_TRANSPORT,
        toolVersion: evidence.toolVersion,
        faultSnapshotCapability: faultSnapshotCapabilityOf(evidence.toolVersion),
        mac: evidence.serial,
        probeSerial: evidence.serial,
        deviceId: targetDeviceId,
        targetDeviceId,
        endpointLocator,
        chip: chipIdentity.value.chip,
        identity: { ...targetIdentity },
        targetIdentity: {
          deviceId: targetDeviceId,
          chip: chipIdentity.value.chip,
          devId: chipIdentity.value.deviceId,
          ...(targetIdentity.uid === undefined ? {} : { uid: targetIdentity.uid }),
        },
        ...(securityState === null ? {} : { securityState }),
        dapInfo: { ...dapInfo, components: [...dapInfo.components] },
        target: activeTarget,
        targetType: parsedTargets.types[activeTarget] ?? null,
        targets: [...evidence.targets],
        targetState: stateReply.state,
        dpidr: evidence.dpidr,
        swdTransport: evidence.swdTransport,
        cpu0Reachable: true,
        cpu0Examined: true,
        dualCoreClaim: false,
        startup: {
          waitedForExam: false,
          waitMs: null,
          connectionLogSettleMs: 0,
          connectionLogsObserved: false,
        },
        connectionEvidence: connectionEvidenceSnapshot(),
        tclPort,
        pid: child?.pid ?? null,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  async function openImpl({ operationId, signal, timeoutMs, params = {} }) {
    if (opened) {
      return failure('session/validation-failed', 'OpenOCD 会话已经打开', { details: { reason: 'already-open' } });
    }
    connectWindowOpen = true;
    const started = await waitWithSignal(start(), signal, operationId);
    if (started.ok !== true) {
      if (started.cancelled === true) {
        await failOpen(cancelledResult({ operationId, reason: 'caller' }), undefined);
        return cancelledResult({ operationId, reason: 'caller' });
      }
      return failOpen(started, operationId);
    }
    if (signal?.aborted === true) return failOpen(cancelledResult({ operationId, reason: 'caller' }), undefined);
    let problem = livenessFailure(operationId, { requireSocket: false });
    if (problem !== null) return failOpen(problem, operationId);
    if (expectedSerial !== null) {
      scanIdentityTail();
      if (evidence.serial === null || evidence.serial.toLowerCase() !== expectedSerial.trim().toLowerCase()) {
        return failOpen(failure('device/target-absent', '打开到的探针身份与预绑定不一致', {
          details: {
            reason: 'probe-serial-mismatch',
            expected: expectedSerial,
            actual: evidence.serial,
            ...typeof operationId === 'string' ? { operationId } : {},
          },
        }), undefined);
      }
    }
    const connected = await waitWithSignal(connectTcl(tclPort, signal), signal, operationId);
    if (connected.ok !== true) return failOpen(connected, operationId);
    problem = livenessFailure(operationId);
    if (problem !== null) return failOpen(problem, operationId);
    if (isSwdProfile) {
      return openSwdImpl({ operationId, signal, timeoutMs });
    }
    const targets = await sendCommand('targets', { operationId, signal, timeoutMs });
    if (targets.ok !== true) return failOpen(targets, operationId);
    problem = livenessFailure(operationId);
    if (problem !== null) return failOpen(problem, operationId);
    const parsedTargets = parseTargetsOutput(targets.value);
    const list = parsedTargets.names;
    const cpu0Matches = list.filter((name) => name === DEBUG_OPENOCD_CPU0);
    if (cpu0Matches.length !== 1) {
      return failOpen(failure('device/target-absent', cpu0Matches.length > 1 ? 'OpenOCD 列出的 CPU0 目标不唯一' : 'OpenOCD 没有列出 CPU0 目标', {
        details: {
          reason: cpu0Matches.length > 1 ? 'target-ambiguous' : 'cpu0-target-missing',
          targets: list,
          ...typeof operationId === 'string' ? { operationId } : {},
        },
      }), undefined);
    }
    evidence.targets = list;
    problem = scanEvidenceOrFailure();
    if (problem !== null) return failOpen(problem, operationId);
    const settle = await classifyLinkDeath(await waitConnectionLogs(signal, operationId), operationId);
    if (signal?.aborted === true) {
      return failOpen(cancelledResult({ operationId, reason: 'caller' }), undefined);
    }
    if (settle.failure !== null) return failOpen(settle.failure, operationId);
    problem = livenessFailure(operationId) ?? scanEvidenceOrFailure();
    if (problem !== null) return failOpen(problem, operationId);
    if (params.selectTarget === true) {
      const selected = await sendCommand(`targets ${activeTarget}`, { operationId, signal, timeoutMs });
      if (selected.ok !== true) return failOpen(selected, operationId);
      problem = livenessFailure(operationId);
      if (problem !== null) return failOpen(problem, operationId);
    }
    // 最后一次复核与置 opened 之间无 await：settle 结束瞬间死亡/断链也不会漏检。
    opened = true;
    // item 227：cpu1 failed 且日志是 `[esp32s3.cpu1] Unexpected OCD_ID = 0...` 形态时，只附结构化诊断；
    // cpu1Examination/dualCoreClaim/互斥判定一律不变。
    const cpu1NotStartedHint = evidence.cpu1Examination === 'failed' && evidence.cpu1OcdIdZero === true
      ? { reason: 'cpu1-ocd-id-zero', message: '固件可能未启动 CPU1，CPU0 调试不受影响' }
      : null;
    return {
      ok: true,
      value: {
        source: DEBUG_OPENOCD_SOURCE,
        profile,
        transport: 'jtag',
        toolVersion: evidence.toolVersion,
        faultSnapshotCapability: faultSnapshotCapabilityOf(evidence.toolVersion),
        mac: evidence.serial,
        probeSerial: evidence.serial,
        chip: activeChip,
        deviceId: `${activeChip}:${evidence.serial}`,
        endpointLocator: `usb-jtag://303A:1001/${evidence.serial}`,
        target: DEBUG_OPENOCD_CPU0,
        targets: [...evidence.targets],
        cpu0Reachable: true,
        cpu0Examined: true,
        cpu1Examination: evidence.cpu1Examination,
        ...cpu1NotStartedHint === null ? {} : { cpu1NotStartedHint },
        dualCoreClaim: false,
        resetCause: evidence.resetCause === null ? null : { ...evidence.resetCause },
        haltedDuringConnect: evidence.haltedDuringConnect,
        haltedPc: evidence.haltedPc,
        startup: {
          waitedForExam: true,
          waitMs: started.value?.startupWaitMs ?? null,
          connectionLogSettleMs: settle.waitedMs,
          connectionLogsObserved: settle.observed,
        },
        connectionEvidence: connectionEvidenceSnapshot(),
        tclPort,
        pid: child?.pid ?? null,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  /** 选中当前 profile 的绑定目标：ESP 默认可能是 cpu1；SWD 只选显式配置的目标名。 */
  async function selectCpu0({ operationId, signal, timeoutMs }) {
    const selected = await sendCommand(`targets ${activeTarget}`, { operationId, signal, timeoutMs });
    if (selected.ok !== true) return selected;
    return null;
  }

  /** 目标状态查询（真实 Tcl：`<target> curstate`）；读不到就回 unknown，不猜。 */
  async function targetStateOf({ operationId, signal, timeoutMs }) {
    const reply = await sendCommand(`${activeTarget} curstate`, { operationId, signal, timeoutMs });
    if (reply.ok !== true) {
      return { ok: false, state: 'unknown', reply };
    }
    return { ok: true, state: parseTargetState(reply.value), reply };
  }

  function coreEvidence(state, extra = {}) {
    return {
      core: 0,
      target: activeTarget,
      state,
      source: DEBUG_OPENOCD_SOURCE,
      ...extra,
    };
  }

  function revokedCapture(before = 'unknown', after = before, owned = false) {
    const manual = after === 'unknown' || after === 'halted';
    return failure('host/unauthorized', manual
      ? 'Capture authorization lost. Inspect target manually before resuming.'
      : 'Capture authorization lost.', {
      details: { reason: 'capture-authorization-lost', before, after, haltedByUs: owned,
        ownership: owned ? 'owned' : 'unconfirmed', captureStatus: 'failed',
        restore: manual ? 'preserved' : 'not_needed',
        ...(manual ? { warning: 'manual-intervention-required' } : {}) },
    });
  }

  async function stateImpl({ operationId, signal, timeoutMs, params = {} }) {
    if (params.canCapture?.() === false) return revokedCapture();
    const targets = await sendCommand('targets', { operationId, signal, timeoutMs });
    if (targets.ok !== true) return targets;
    const parsedTargets = parseTargetsOutput(targets.value);
    const list = parsedTargets.names;
    const matches = list.filter((name) => name === activeTarget);
    if (matches.length !== 1) {
      return failure('device/target-absent', matches.length > 1 ? 'OpenOCD 目标不唯一，拒绝猜选' : 'OpenOCD 没有列出预期目标', {
        details: { reason: matches.length > 1 ? 'target-ambiguous' : 'target-not-found', expectedTarget: activeTarget, targets: list },
      });
    }
    if (params.canCapture?.() === false) return revokedCapture();
    const current = await targetStateOf({ operationId, signal, timeoutMs });
    if (current.ok !== true) return current.reply;
    if (params.canCapture?.() === false) return revokedCapture(current.state);
    let pc = null;
    if (current.state === 'halted') {
      const reply = await sendCommand('reg pc', { operationId, signal, timeoutMs });
      if (reply.ok === true) {
        const parsed = parseRegister(reply.value, 'pc');
        if (parsed !== null) pc = parsed.value;
      }
    }
    const cores = isSwdProfile
      ? [coreEvidence(current.state, {
          ...current.state === 'unknown' ? { reason: 'target-state-unreadable' } : {},
          ...pc === null ? {} : { pc },
        })]
      : [
          coreEvidence(current.state, {
            ...current.state === 'unknown' ? { reason: 'target-state-unreadable' } : {},
            ...pc === null ? {} : { pc },
          }),
          coreEvidence('unknown', {
            core: 1,
            target: 'esp32s3.cpu1',
            reason: evidence.cpu1Examination === 'failed' ? 'examination-failed' : 'not-examined',
          }),
        ];
    return {
      ok: true,
      value: {
        source: DEBUG_OPENOCD_SOURCE,
        profile,
        transport: isSwdProfile ? DEBUG_OPENOCD_SWD_TRANSPORT : 'jtag',
        cores,
        targetStateUnknown,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  /** 有界读一段内存；只读适配器，不 halt、不 resume。 */
  async function readMemoryBlock({ address, length, operationId, signal, timeoutMs }) {
    // 真实 OpenOCD Tcl：`read_memory <address> <width_bits> <count>`；内存读取按 32 位字。
    const count = Math.floor(length / 4);
    const reply = await sendCommand(`read_memory ${address} 32 ${count}`, { operationId, signal, timeoutMs });
    if (reply.ok !== true) return { ok: false, failure: reply };
    const words = parseMemoryWords(reply.value, length);
    if (words === null || words.length < count) {
      return {
        ok: false,
        failure: failure('device/outcome-unknown', `OpenOCD 返回的内存块 ${address} 长度不足`, {
          details: { reason: 'memory-malformed', address, length, raw: String(reply.value ?? '').slice(0, 128) },
        }),
      };
    }
    const trimmed = words.slice(0, count);
    // 附带小端字节串，inspect 侧按字节序返回有效长度；words 仍是原始 32 位值。
    const bytes = [];
    for (const word of trimmed) {
      const value = Number.parseInt(word.slice(2), 16);
      bytes.push(`0x${(value & 0xff).toString(16).padStart(2, '0')}`);
      bytes.push(`0x${((value >>> 8) & 0xff).toString(16).padStart(2, '0')}`);
      bytes.push(`0x${((value >>> 16) & 0xff).toString(16).padStart(2, '0')}`);
      bytes.push(`0x${((value >>> 24) & 0xff).toString(16).padStart(2, '0')}`);
    }
    return { ok: true, block: { kind: 'memory', address, length, endian: 'little', values: trimmed, bytes } };
  }

  /**
   * v2.0 §4.2 的本地采集序列：预检 → 记录原状态 → 只在确认运行且允许干预时 halt →
   * 按预算采集 → 只恢复本次暂停的核 → 读回核实。整个序列在适配器内部队列里一次跑完，
   * 中间不给第二条控制命令插队。
   */
  async function safetyCleanupHalt(guard, args) {
    if (guard === null || typeof guard !== 'object') return;
    if (guard.issued !== true || guard.cleanupDone === true) return;
    if (guard.haltedByUs !== true || guard.ownedToken === null || guard.restoreAttempted === true) return;
    guard.restoreAttempted = true;
    const operationId = args?.operationId;
    const timeoutMs = args?.timeoutMs;
    try {
      if (typeof guard.enterCleanupPhase === 'function') guard.enterCleanupPhase();
      const verifyState = await targetStateOf({ operationId, signal: null, timeoutMs });
      const token = stopTokenSnapshot();
      const sameReason = (token.last?.reason ?? null) === (guard.ownedToken.last?.reason ?? null);
      const sameStop = verifyState.ok === true && verifyState.state === 'halted'
        && token.seq === guard.ownedToken.seq && token.resets === guard.ownedToken.resets && sameReason;
      if (!sameStop) { targetStateUnknown = true; return; }
      if (typeof guard.canClean !== 'function' || guard.canClean(true) !== true) { targetStateUnknown = true; return; }
      const resume = await sendCommand('resume', {
        operationId,
        signal: null,
        timeoutMs: Math.max(500, Math.min(timeoutMs ?? requestTimeoutMs, requestTimeoutMs)),
      });
      if (resume.ok !== true) { targetStateUnknown = true; return; }
      const verify = await targetStateOf({ operationId, signal: null, timeoutMs });
      if (verify.ok !== true || verify.state !== 'running') targetStateUnknown = true;
    } catch {
      targetStateUnknown = true;
    } finally {
      guard.cleanupDone = true;
    }
  }

  async function captureImpl(args) {
    const guard = {
      issued: false,
      cleanupDone: false,
      restoreAttempted: false,
      haltedByUs: false,
      ownedToken: null,
      canClean: null,
      enterCleanupPhase: null,
    };
    try {
      return await captureImplInner(args, guard);
    } finally {
      if (guard.issued === true && guard.cleanupDone !== true) {
        await safetyCleanupHalt(guard, args);
        guard.cleanupDone = true;
      }
    }
  }

  async function captureImplInner({ operationId, signal, timeoutMs, params = {} }, haltGuard) {
    const core = Number.isInteger(params.core) ? params.core : 0;
    if (core !== 0) {
      return failure('device/unsupported', `只支持 CPU0 采集，收到 core=${core}`, {
        details: { reason: 'core-not-supported', core, stage: 'preflight', captureStatus: 'not_started' },
      });
    }
    if (params.resume !== undefined && params.resume !== 'if_running') {
      return failure('session/validation-failed', `不支持的 resume 策略 ${String(params.resume)}`, {
        details: { reason: 'resume-policy-unsupported', stage: 'preflight', captureStatus: 'not_started' },
      });
    }
    const pauseBudgetMs = Number.isInteger(params.pauseBudgetMs) ? params.pauseBudgetMs : 1500;
    const maxItems = Number.isInteger(params.maxItems) && params.maxItems > 0 ? params.maxItems : 32;
    const maxBytes = Number.isInteger(params.maxBytes) && params.maxBytes > 0 ? params.maxBytes : 4096;
    const startedAt = now();
    const deadline = startedAt + Math.max(50, pauseBudgetMs);
    const opExtra = typeof operationId === 'string' ? { operationId } : {};

    // 真实 OpenOCD 默认 target 可能是 cpu1；先选中 cpu0，后续 halt/reg/read_memory 才作用于 cpu0。
    const { canCapture = () => true, canClean = () => false, markHaltedByUs = () => {}, enterCleanupPhase = () => {}, beginHalt = null } = params;
    if (!canCapture()) return revokedCapture();
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) {
      return {
        ...selected,
        error: {
          ...selected.error,
          details: { ...(selected.error?.details ?? {}), stage: 'precheck', capture: 'not_started', captureStatus: 'not_started' },
        },
      };
    }

    // ① 预检：原状态读不到就拒绝自动暂停；这是 v2.0 “原状态未知不得自动恢复”的起点。
    if (!canCapture()) return revokedCapture();
    const beforeState = await targetStateOf({ operationId, signal, timeoutMs });
    if (beforeState.ok !== true) {
      return {
        ...beforeState.reply,
        error: {
          ...beforeState.reply.error,
          details: {
            ...(beforeState.reply.error?.details ?? {}),
            stage: 'precheck',
            capture: 'not_started',
            captureStatus: 'not_started',
            before: 'unknown',
            after: 'unknown',
            restore: 'unknown',
          },
        },
      };
    }
    const before = beforeState.state;
    if (!canCapture()) return revokedCapture(before);
    if (before === 'unknown') {
      return failure('device/outcome-unknown', '目标原状态未知，拒绝自动暂停', {
        details: { reason: 'state-unknown', stage: 'precheck', capture: 'not_started', captureStatus: 'not_started', before, after: before, restore: 'unknown' },
      });
    }

    // ② 只在确认运行且调用方允许干预时 halt；原来已停只读，不改归属。
    //    归属核验：发送 halt 后读回状态与停止台账；只有唯一一条本次 debug-request 新停止
    //    （没有并发断点/故障/复位抢跑）才认定是我们造成的停止，否则保留现场绝不 resume。
    let haltedByUs = false;
    let ownership = before === 'halted' ? 'pre-existing' : 'unconfirmed';
    let ownedStop = null;
    let haltAt = null;
    let revokedDuringHalt = false;
    if (before === 'running') {
      if (!canCapture()) return revokedCapture(before);
      const preHalt = stopTokenSnapshot();
      // DOT-004：halt 发出前先在 finally 可访问的在途结构中记录原运行态与本次指令识别信息。
      if (haltGuard !== null && typeof haltGuard === 'object') {
        haltGuard.before = before;
        haltGuard.core = core;
        haltGuard.preHalt = preHalt;
        haltGuard.canClean = canClean;
        haltGuard.enterCleanupPhase = enterCleanupPhase;
        haltGuard.issued = true;
      }
      try {
        if (typeof beginHalt === 'function') beginHalt({ before, core, preHalt });
      } catch {
        // 记录失败不跳过后续 fail-closed 归属核验与有限清理。
      }
      const halt = await sendCommand('halt', { operationId, signal, timeoutMs });
      if (halt.ok !== true) {
        targetStateUnknown = true;
        return {
          ...halt,
          error: {
            ...halt.error,
            details: {
              ...(halt.error?.details ?? {}),
              stage: 'halt',
              capture: 'not_started',
              captureStatus: 'not_started',
              before,
              after: 'unknown',
              restore: 'unknown',
              haltedByUs: false,
              ownership: 'unconfirmed',
              warning: 'target-state-unknown',
              targetStateUnknown: true,
              reason: halt.error?.details?.reason ?? 'halt-failed',
            },
          },
        };
      }
      // ACK 成功本身不足以证明归属；撤权/到期后仍只做只读状态与停止台账的归属核对，不采集数据。
      const afterHalt = await targetStateOf({ operationId, signal: signal?.aborted === true ? null : signal, timeoutMs });
      const token = stopTokenSnapshot();
      const newStops = token.seq - preHalt.seq;
      const resetSeen = token.resets > preHalt.resets;
      const lastReason = newStops === 1 && token.last !== null && token.last.seq === preHalt.seq + 1 ? token.last.reason : null;
      const owned = afterHalt.ok === true && afterHalt.state === 'halted'
        && !resetSeen && newStops === 1 && lastReason === 'debug-request';
      if (!owned) {
        const observedReason = newStops > 0 ? (lastReason ?? token.last?.reason ?? 'unknown') : 'unconfirmed';
        ownership = EXTERNAL_STOP_REASONS.has(observedReason) ? 'external' : 'unconfirmed';
        const afterObserved = afterHalt.ok === true ? afterHalt.state : 'unknown';
        return failure('device/outcome-unknown', `halt 后停止归属未确认（${observedReason}），保留现场且不自动恢复`, {
          details: {
            ...opExtra,
            stage: 'halt',
            reason: 'stop-ownership-unconfirmed',
            capture: 'not_started',
            captureStatus: 'not_started',
            before,
            after: afterObserved,
            restore: 'preserved',
            haltedByUs: false,
            ownership,
            stopReason: observedReason,
            warning: 'stop-ownership-unconfirmed',
            stopToken: token,
          },
        });
      }
      haltedByUs = true;
      markHaltedByUs();
      ownership = 'owned';
      ownedStop = token.last === null ? { seq: token.seq, reason: 'debug-request', pc: null } : { ...token.last };
      if (haltGuard !== null && typeof haltGuard === 'object') {
        haltGuard.haltedByUs = true;
        haltGuard.ownedToken = token;
      }
      haltAt = now();
      if (!canCapture()) revokedDuringHalt = true;
    }
    const ownedToken = stopTokenSnapshot();

    // ③ 按预算采集：必需项失败保留首错，可选缺失只记 missing；maxItems/maxBytes 与
    //    剩余暂停预算真实执行，超限即停并让完整性反映为 partial/failed。
    const data = { registers: {}, memory: [], stack: null, missing: [] };
    let firstError = null;
    let budgetExhausted = false;
    let itemsDone = 0;
    let bytesDone = 0;
    const registerNames = Array.isArray(params.registers) && params.registers.length > 0
      ? params.registers
      : (isArmTarget ? ['pc', 'lr', 'sp', 'psr'] : ['pc', 'ps', 'a1']);
    const memoryBlocks = Array.isArray(params.memory) ? params.memory : [];
    const stackDepth = Number.isInteger(params.stackDepth) && params.stackDepth > 0 ? params.stackDepth : 0;
    const requiredItemCount = Number.isInteger(params.requiredItemCount)
      ? params.requiredItemCount
      : registerNames.length + memoryBlocks.length + (stackDepth > 0 ? 1 : 0);
    const aborted = () => signal?.aborted === true;
    const pauseLeft = () => deadline - now();
    const readTimeout = () => Math.max(50, Math.min(
      Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : requestTimeoutMs,
      Math.max(50, pauseLeft()),
    ));
    const takeBudget = (bytes) => itemsDone + 1 <= maxItems && bytesDone + bytes <= maxBytes;
    const noteCancelled = (missing) => {
      data.missing.push(missing);
      if (firstError === null) firstError = cancelledResult({ operationId, reason: 'caller' });
    };

    let captureRevoked = false;
    if (revokedDuringHalt) {
      captureRevoked = true;
      if (firstError === null) firstError = revokedCapture(before, before, haltedByUs);
    }
    for (const name of registerNames) {
      if (captureRevoked || !canCapture()) {
        captureRevoked = true;
        if (firstError === null) firstError = revokedCapture(before, before, haltedByUs);
        break;
      }
      if (aborted()) { noteCancelled({ kind: 'register', name, reason: 'cancelled' }); continue; }
      if (pauseLeft() <= 0) {
        budgetExhausted = true;
        data.missing.push({ kind: 'register', name, reason: 'pause-budget-exhausted' });
        continue;
      }
      if (!takeBudget(4)) {
        budgetExhausted = true;
        data.missing.push({ kind: 'register', name, reason: 'budget-exhausted' });
        continue;
      }
      const wireName = openOcdRegisterName(name);
      if (wireName === null) {
        data.missing.push({ kind: 'register', name, reason: 'register-unsupported' });
        continue;
      }
      const reply = await sendCommand(`reg ${wireName}`, { operationId, signal, timeoutMs: readTimeout() });
      if (reply.ok !== true) {
        if (firstError === null) firstError = reply;
        const reason = reply.error?.details?.reason ?? 'read-failed';
        const detail = sanitizeFaultDetail(reply.error?.details?.tclError ?? reply.error?.message ?? '');
        data.missing.push({ kind: 'register', name, reason, ...detail === '' ? {} : { detail } });
        continue;
      }
      const parsed = parseRegister(reply.value, name);
      if (parsed === null) {
        if (firstError === null) {
          firstError = failure('device/outcome-unknown', `OpenOCD 返回的 ${name} 无法解析`, {
            details: { reason: 'register-malformed', register: name, raw: sanitizeFaultDetail(reply.value).slice(0, 128) },
          });
        }
        const detail = malformedRegisterDetailOf(reply);
        data.missing.push({ kind: 'register', name, reason: 'register-malformed', ...detail === '' ? {} : { detail } });
        continue;
      }
      data.registers[name] = parsed.value;
      itemsDone += 1;
      bytesDone += 4;
    }
    for (const block of memoryBlocks) {
      if (captureRevoked || !canCapture()) { captureRevoked = true; if (firstError === null) firstError = revokedCapture(before, before, haltedByUs); break; }
      if (aborted()) { noteCancelled({ kind: 'memory', address: block.address, length: block.length, reason: 'cancelled' }); continue; }
      if (pauseLeft() <= 0) {
        budgetExhausted = true;
        data.missing.push({ kind: 'memory', address: block.address, length: block.length, reason: 'pause-budget-exhausted' });
        continue;
      }
      if (!takeBudget(block.length)) {
        budgetExhausted = true;
        data.missing.push({ kind: 'memory', address: block.address, length: block.length, reason: 'budget-exhausted' });
        continue;
      }
      const read = await readMemoryBlock({
        address: block.address,
        length: block.length,
        operationId,
        signal,
        timeoutMs: readTimeout(),
      });
      if (read.ok !== true) {
        if (firstError === null) firstError = read.failure;
        data.missing.push({ kind: 'memory', address: block.address, length: block.length, reason: read.failure?.error?.details?.reason ?? 'read-failed' });
        continue;
      }
      data.memory.push(read.block);
      itemsDone += 1;
      bytesDone += block.length;
    }
    if (stackDepth > 0 && !captureRevoked && canCapture()) {
      const sp = data.registers.sp ?? (isArmTarget ? null : data.registers.a1) ?? null;
      if (aborted()) {
        noteCancelled({ kind: 'stack', reason: 'cancelled' });
      } else if (sp === null) {
        data.missing.push({ kind: 'stack', reason: 'stack-pointer-not-captured' });
      } else {
        const length = Math.min(256, stackDepth * 4);
        const unsafe = memoryRangeProblem(sp, length, targetMemoryRanges);
        if (unsafe !== null) {
          data.missing.push({ kind: 'stack', reason: 'unsafe-stack-pointer', detail: unsafe });
        } else if (pauseLeft() <= 0) {
          budgetExhausted = true;
          data.missing.push({ kind: 'stack', reason: 'pause-budget-exhausted' });
        } else if (!takeBudget(length)) {
          budgetExhausted = true;
          data.missing.push({ kind: 'stack', reason: 'budget-exhausted' });
        } else {
          const stack = await readMemoryBlock({ address: sp, length, operationId, signal, timeoutMs: readTimeout() });
          if (stack.ok === true) {
            data.stack = { pointer: sp, depth: Math.floor(length / 4), endian: 'little', words: stack.block.values, bytes: stack.block.bytes };
            itemsDone += 1;
            bytesDone += length;
          } else {
            if (firstError === null) firstError = stack.failure;
            data.missing.push({ kind: 'stack', reason: stack.failure?.error?.details?.reason ?? 'read-failed' });
          }
        }
      }
    }
    data.budgetExhausted = budgetExhausted;
    data.elapsedMs = now() - startedAt;

    // 独立采集状态：按必需项成功程度计算，不因恢复失败/读取失败改写成 complete。
    const succeededItems = Object.keys(data.registers).length + data.memory.length + (data.stack === null ? 0 : 1);
    let captureStatus;
    if (succeededItems === 0) captureStatus = 'failed';
    else if (succeededItems >= requiredItemCount && !budgetExhausted && data.missing.length === 0) captureStatus = 'complete';
    else captureStatus = 'partial';
    if (firstError === null && captureStatus !== 'complete') {
      firstError = failure('device/outcome-unknown', `采集未完成必需项（${succeededItems}/${requiredItemCount}，${captureStatus}）`, {
        details: { reason: budgetExhausted ? 'capture-budget-exhausted' : 'capture-incomplete' },
      });
    }

    // ④ 清理路径：只恢复本次确实暂停且清理前仍属同一次停止的核；取消/读失败也执行。
    enterCleanupPhase();
    //    外部断点/故障/复位/未知停止/链路断开一律不 resume，保留现场并在顶层告警。
    let after = before;
    let restore = 'not_needed';
    let restoreWarning = null;
    let ownershipLost = false;
    const linkUsable = () => failed === null && linkFailed === null && socket !== null;
    if (haltedByUs) {
      let sameStop = false;
      if (!canCapture()) captureRevoked = true;
      if (linkUsable()) {
        const verifyState = await targetStateOf({ operationId, signal: null, timeoutMs });
        const token = stopTokenSnapshot();
        const sameReason = (token.last?.reason ?? null) === (ownedToken.last?.reason ?? null);
        sameStop = verifyState.ok === true && verifyState.state === 'halted'
          && token.seq === ownedToken.seq && token.resets === ownedToken.resets && sameReason;
        if (!sameStop) {
          ownershipLost = true;
          if (verifyState.ok === true && verifyState.state !== 'halted') ownership = 'changed';
          else if (!sameReason && EXTERNAL_STOP_REASONS.has(token.last?.reason)) ownership = 'external';
          else ownership = 'lost';
          after = verifyState.ok === true ? verifyState.state : 'unknown';
          restore = 'unverified';
          restoreWarning = 'stop-ownership-lost';
          if (firstError === null) {
            firstError = failure('device/outcome-unknown', '清理前停止归属已变化，保留现场且不恢复外部停止', {
              details: { reason: 'stop-ownership-lost', stage: 'verify_restore', before, after, stopToken: token },
            });
          }
        }
      } else {
        ownershipLost = true;
        ownership = 'link-lost';
        after = 'unknown';
        restore = 'unverified';
        restoreWarning = 'link-unavailable-no-resume';
        if (firstError === null) {
          firstError = failure('device/outcome-unknown', '链路不可用，无法确认恢复，不盲 resume', {
            details: { reason: 'restore-unconfirmed', stage: 'verify_resume' },
          });
        }
      }
      if (!ownershipLost) {
        const duplicate = haltGuard !== null && typeof haltGuard === 'object' && haltGuard.restoreAttempted === true;
        // 授权仍有效时按原路径恢复；撤权/到期后只允许 owned-halt 清理授权（canClean）核验归属。
        // 直接驱动适配器的测试/嵌入方未注入 canClean 时，仍须满足授权有效与同一次 stop 核验。
        const cleanAllowed = !duplicate && (canCapture() === true || canClean(true) === true);
        if (duplicate || !cleanAllowed) {
          ownershipLost = true;
          if (duplicate) {
            restore = 'unverified';
            restoreWarning = 'duplicate-cleanup-guard';
          } else {
            ownership = 'lost';
            after = 'unknown';
            restore = 'unverified';
            restoreWarning = 'cleanup-ownership-unverified';
          }
          if (firstError === null) {
            firstError = failure('device/outcome-unknown', duplicate
              ? '重复清理被阻止，未再次恢复'
              : '清理归属无法确认，保留现场且不恢复', {
              details: { reason: restoreWarning, stage: duplicate ? 'verify_resume' : 'verify_restore', before, after },
            });
          }
        } else if (haltGuard !== null && typeof haltGuard === 'object') {
          haltGuard.restoreAttempted = true;
        }
      }
      if (!ownershipLost) {
        const resume = await sendCommand('resume', {
          operationId,
          signal: signal?.aborted === true ? null : signal,
          timeoutMs: signal?.aborted === true
            ? Math.min(1_000, requestTimeoutMs)
            : Math.max(500, Math.min(timeoutMs ?? requestTimeoutMs, requestTimeoutMs)),
        });
        if (resume.ok !== true) {
          targetStateUnknown = true;
          after = 'unknown';
          restore = 'unverified';
          restoreWarning = 'resume-failed';
          if (firstError === null) firstError = resume;
        } else {
          if (!canCapture()) captureRevoked = true;
          const verify = await targetStateOf({ operationId, signal: null, timeoutMs });
          if (verify.ok === true && verify.state === 'running') {
            after = 'running';
            restore = 'resumed';
          } else {
            targetStateUnknown = true;
            after = 'unknown';
            restore = 'unverified';
            restoreWarning = 'resume-unconfirmed';
            if (firstError === null) {
              firstError = failure('device/outcome-unknown', 'OpenOCD resume 后未能读回 running', {
                details: { reason: 'resume-unconfirmed' },
              });
            }
          }
        }
      }
    } else {
      after = before;
      restore = 'not_needed';
    }
    if (haltGuard !== null && typeof haltGuard === 'object') haltGuard.cleanupDone = true;
    if (captureRevoked || !canCapture()) {
      if (firstError === null || firstError.error?.details?.reason === 'capture-authorization-lost') {
        firstError = revokedCapture(before, after, haltedByUs);
      }
      captureStatus = 'failed';
      data.registers = {};
      data.memory = [];
      data.stack = null;
    }
    const haltDurationMs = haltAt === null ? 0 : Math.max(0, now() - haltAt);
    const restoreFailed = haltedByUs && restore === 'unverified';
    const evidenceValue = {
      core,
      before,
      after,
      haltedByUs,
      restore,
      restoreStatus: restore,
      captureStatus,
      capture: data,
      ownership,
      stopIdentity: ownedStop === null ? null : { ...ownedStop },
      stopToken: stopTokenSnapshot(),
      haltedByUsStop: ownedStop === null ? null : { ...ownedStop },
      haltDurationMs,
      ...restoreWarning === null ? {} : { warning: restoreWarning },
      ...ownershipLost ? { ownershipLost: true } : {},
      consistency: {
        capturedWhileHalted: haltedByUs || before === 'halted',
        dmaOrOtherCoreMayWrite: true,
        note: 'CPU0 halt does not stop DMA or CPU1; snapshot consistency is limited to the captured moment',
      },
      ...opExtra,
    };

    // ⑤ 采集成功与恢复成功是两个独立事实：恢复失败必须顶层可见，且不能把采集失败标成 complete。
    if (firstError !== null || captureStatus !== 'complete' || restoreFailed) {
      let primary = firstError;
      if (restoreFailed) {
        primary = failure('device/outcome-unknown', restoreWarning === 'stop-ownership-lost'
          ? '清理前停止归属已变化，未恢复外部停止现场'
          : '恢复未确认，禁止盲 resume', {
          details: { reason: restoreWarning ?? 'restore-unconfirmed', stage: restoreWarning === 'stop-ownership-lost' ? 'verify_restore' : 'verify_resume' },
        });
      } else if (primary === null) {
        primary = failure('device/outcome-unknown', '采集未完成', {
          details: { reason: 'capture-incomplete', stage: 'capture' },
        });
      }
      return {
        ...primary,
        error: {
          ...primary.error,
          code: restoreFailed ? 'device/outcome-unknown' : primary.error?.code,
          details: {
            ...(primary.error?.details ?? {}),
            ...opExtra,
            stage: restoreFailed ? (restoreWarning === 'stop-ownership-lost' ? 'verify_restore' : 'verify_resume') : 'capture',
            captureStatus,
            ...evidenceValue,
            capture: data,
            restoreFailed,
            ...firstError === null || primary === firstError ? {} : { causeCode: firstError.error?.code ?? null },
          },
        },
      };
    }
    return { ok: true, value: evidenceValue };
  }

  /** 实时读：只在确认已停的核上执行；运行核返回 needs-halt，不隐式暂停。 */
  async function liveReadImpl({ operationId, signal, timeoutMs, params = {} }) {
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const state = await targetStateOf({ operationId, signal, timeoutMs });
    if (state.ok !== true) return state.reply;
    if (state.state !== 'halted') {
      return failure('device/unsupported', '目标未确认停止，实时读拒绝隐式暂停', {
        details: {
          reason: state.state === 'running' ? 'needs-halt' : 'state-unknown',
          stage: 'precheck',
          before: state.state,
        },
      });
    }
    // 停止身份：读前记录停止台账；读后必须仍是同一次停止，不只比对 halted 状态。
    const stopBefore = stopTokenSnapshot();
    const data = { registers: {}, memory: [], stack: null, missing: [] };
    let firstError = null;
    for (const name of Array.isArray(params.registers) ? params.registers : []) {
      const wireName = openOcdRegisterName(name);
      if (wireName === null) {
        return failure('session/validation-failed', `unsupported register name ${String(name)}`, {
          details: { reason: 'register-unsupported', register: String(name) },
        });
      }
      const reply = await sendCommand(`reg ${wireName}`, { operationId, signal, timeoutMs });
      if (reply.ok !== true) {
        if (firstError === null) firstError = reply;
        const reason = reply.error?.details?.reason ?? 'read-failed';
        const detail = sanitizeFaultDetail(reply.error?.details?.tclError ?? reply.error?.message ?? '');
        data.missing.push({ kind: 'register', name, reason, ...detail === '' ? {} : { detail } });
        continue;
      }
      const parsed = parseRegister(reply.value, name);
      if (parsed === null) {
        if (firstError === null) {
          firstError = failure('device/outcome-unknown', `OpenOCD 返回的 ${name} 无法解析`, {
            details: { reason: 'register-malformed', register: name },
          });
        }
        const detail = malformedRegisterDetailOf(reply);
        data.missing.push({ kind: 'register', name, reason: 'register-malformed', ...detail === '' ? {} : { detail } });
        continue;
      }
      data.registers[name] = parsed.value;
    }
    for (const block of Array.isArray(params.memory) ? params.memory : []) {
      const read = await readMemoryBlock({ address: block.address, length: block.length, operationId, signal, timeoutMs });
      if (read.ok !== true) {
        if (firstError === null) firstError = read.failure;
        data.missing.push({ kind: 'memory', address: block.address, length: block.length, reason: read.failure?.error?.details?.reason ?? 'read-failed' });
        continue;
      }
      data.memory.push(read.block);
    }
    const verify = await targetStateOf({ operationId, signal: null, timeoutMs });
    const stopAfter = stopTokenSnapshot();
    const sameStop = stopAfter.seq === stopBefore.seq && stopAfter.resets === stopBefore.resets
      && (stopAfter.last?.reason ?? null) === (stopBefore.last?.reason ?? null);
    if (verify.ok !== true || verify.state !== 'halted' || !sameStop) {
      return failure('device/outcome-unknown', '实时读期间目标停止身份发生变化', {
        details: {
          reason: 'stale-stop',
          stage: 'verify_read',
          after: verify.ok === true ? verify.state : 'unknown',
          stopBefore,
          stopAfter,
          data,
        },
      });
    }
    if (firstError !== null) {
      return {
        ...firstError,
        error: {
          ...firstError.error,
          details: { ...(firstError.error?.details ?? {}), stage: 'capture', capture: data },
        },
      };
    }
    return {
      ok: true,
      value: {
        core: 0,
        state: 'halted',
        capture: data,
        stopIdentity: stopBefore.last === null ? null : { ...stopBefore.last },
        stopToken: stopAfter,
        consistency: { capturedWhileHalted: true, dmaOrOtherCoreMayWrite: true },
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  /** 手动 halt：只改执行状态，不生成 snapshot；调用方负责 stopId 归属。 */
  async function haltImpl({ operationId, signal, timeoutMs }) {
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const state = await targetStateOf({ operationId, signal, timeoutMs });
    if (state.ok !== true) return state.reply;
    if (state.state === 'halted') {
      return { ok: true, value: { changed: false, alreadyHalted: true, state: 'halted', before: 'halted' } };
    }
    if (state.state !== 'running') {
      return failure('device/outcome-unknown', '目标状态未知，拒绝 halt', {
        details: { reason: 'state-unknown', stage: 'precheck', state: state.state },
      });
    }
    const halt = await sendCommand('halt', { operationId, signal, timeoutMs });
    if (halt.ok !== true) {
      targetStateUnknown = true;
      return halt;
    }
    return { ok: true, value: { changed: true, alreadyHalted: false, state: 'halted', before: state.state } };
  }

  /** 可取消的等待计时：计入 stats.timers/signalListeners，完成后不滞留句柄。 */
  function waitDelay(ms, signal) {
    if (signal?.aborted === true) return Promise.resolve(false);
    return new Promise((done) => {
      let settled = false;
      let timer = null;
      let listener = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) timer = dropTimer(timer);
        if (listener !== null) {
          signal?.removeEventListener?.('abort', listener);
          listener = null;
          signalListeners -= 1;
        }
        done(value);
      };
      timer = setTimer(() => finish(true), Math.max(1, ms));
      timers += 1;
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
        listener = () => finish(false);
        signal.addEventListener('abort', listener, { once: true });
        signalListeners += 1;
      }
    });
  }

  /** 运行至断点：resume 已确认 running 后等待目标 halt 并读回 PC。 */
  async function waitForHaltedResult({ operationId, signal, timeoutMs, waitTimeoutMs, initialRunning }) {
    const limit = Number.isInteger(waitTimeoutMs) && waitTimeoutMs > 0
      ? waitTimeoutMs
      : (Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : requestTimeoutMs);
    const deadline = now() + limit;
    for (;;) {
      if (signal?.aborted === true) return cancelledResult({ operationId, reason: 'caller' });
      const remaining = deadline - now();
      if (remaining <= 0) break;
      const polled = await targetStateOf({
        operationId,
        signal: signal?.aborted === true ? null : signal,
        timeoutMs: Math.max(1, Math.min(Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : requestTimeoutMs, remaining)),
      });
      if (polled.ok !== true) {
        targetStateUnknown = true;
        return failure('device/outcome-unknown', 'resume 后未能读回状态', {
          details: { reason: 'resume-unconfirmed', stage: 'verify_resume' },
        });
      }
      if (polled.state === 'halted') {
        let pc = null;
        const pcReply = await sendCommand('reg pc', { operationId, signal: null, timeoutMs });
        if (pcReply.ok === true) {
          const parsed = parseRegister(pcReply.value, 'pc');
          if (parsed !== null) pc = parsed.value;
        }
        return {
          ok: true,
          value: {
            changed: true,
            alreadyRunning: initialRunning === true,
            state: 'halted',
            halted: true,
            pc,
            waitedForHalt: true,
          },
        };
      }
      if (polled.state !== 'running') {
        targetStateUnknown = true;
        return failure('device/outcome-unknown', 'resume 后未能读回 running', {
          details: { reason: 'resume-unconfirmed', stage: 'verify_resume' },
        });
      }
      const waited = await waitDelay(Math.min(10, Math.max(1, deadline - now())), signal);
      if (!waited) return cancelledResult({ operationId, reason: 'caller' });
    }
    return failure('device/outcome-unknown', '运行至断点超时', {
      details: { reason: 'run-to-breakpoint-timeout', stage: 'verify_resume', after: 'running' },
    });
  }

  /** 手动 resume：先读回，只有确认已停才恢复；原状态未知不盲目恢复。 */
  async function resumeImpl({ operationId, signal, timeoutMs, params = {} }) {
    const waitForHalt = params?.waitForHalt === true;
    const waitTimeoutMs = params?.waitTimeoutMs;
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const state = await targetStateOf({ operationId, signal, timeoutMs });
    if (state.ok !== true) return state.reply;
    if (state.state === 'running') {
      if (waitForHalt) {
        return waitForHaltedResult({ operationId, signal, timeoutMs, waitTimeoutMs, initialRunning: true });
      }
      return { ok: true, value: { changed: false, alreadyRunning: true, state: 'running' } };
    }
    if (state.state !== 'halted') {
      return failure('device/outcome-unknown', '目标状态未知，拒绝 resume', {
        details: { reason: 'state-unknown', stage: 'precheck', state: state.state },
      });
    }
    const resume = await sendCommand('resume', { operationId, signal, timeoutMs });
    if (resume.ok !== true) {
      targetStateUnknown = true;
      return resume;
    }
    const verify = await targetStateOf({ operationId, signal: null, timeoutMs });
    if (verify.ok !== true) {
      targetStateUnknown = true;
      return failure('device/outcome-unknown', 'resume 后未能读回状态', {
        details: { reason: 'resume-unconfirmed', stage: 'verify_resume' },
      });
    }
    if (verify.state === 'halted') {
      // 断点/观察点命中会让 resume 后立即 halted；读回 pc 交给服务层匹配自有断点。
      let pc = null;
      const pcReply = await sendCommand('reg pc', { operationId, signal: null, timeoutMs });
      if (pcReply.ok === true) {
        const parsed = parseRegister(pcReply.value, 'pc');
        if (parsed !== null) pc = parsed.value;
      }
      return {
        ok: true,
        value: { changed: true, alreadyRunning: false, state: 'halted', halted: true, pc },
      };
    }
    if (verify.state !== 'running') {
      targetStateUnknown = true;
      return failure('device/outcome-unknown', 'resume 后未能读回 running', {
        details: { reason: 'resume-unconfirmed', stage: 'verify_resume' },
      });
    }
    if (waitForHalt) {
      return waitForHaltedResult({ operationId, signal, timeoutMs, waitTimeoutMs, initialRunning: false });
    }
    return { ok: true, value: { changed: true, alreadyRunning: false, state: 'running' } };
  }


  /** 指令级 step：只允许已停核；真实 Tcl `step`，前后各读一次 pc。 */
  async function stepImpl({ operationId, signal, timeoutMs }) {
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const state = await targetStateOf({ operationId, signal, timeoutMs });
    if (state.ok !== true) return state.reply;
    if (state.state !== 'halted') {
      return failure('device/unsupported', '目标未确认停止，step 拒绝隐式暂停', {
        details: { reason: state.state === 'running' ? 'needs-halt' : 'state-unknown', stage: 'precheck', before: state.state },
      });
    }
    const readPc = async () => {
      const reply = await sendCommand('reg pc', { operationId, signal, timeoutMs });
      if (reply.ok !== true) return { ok: false, reply };
      const parsed = parseRegister(reply.value, 'pc');
      return parsed === null ? { ok: false, reply: failure('device/outcome-unknown', 'pc 无法解析', { details: { reason: 'register-malformed', register: 'pc' } }) } : { ok: true, pc: parsed.value };
    };
    const before = await readPc();
    if (before.ok !== true) return before.reply;
    const stepped = await sendCommand('step', { operationId, signal, timeoutMs });
    if (stepped.ok !== true) return stepped;
    const afterState = await targetStateOf({ operationId, signal: null, timeoutMs });
    const after = await readPc();
    if (afterState.ok !== true || afterState.state !== 'halted') {
      targetStateUnknown = true;
      return failure('device/outcome-unknown', 'step 后未读回 halted', {
        details: { reason: 'step-unconfirmed', stage: 'verify_step', after: afterState.ok === true ? afterState.state : 'unknown' },
      });
    }
    if (after.ok !== true) return after.reply;
    return {
      ok: true,
      value: {
        core: 0,
        stepLevel: 'instruction',
        beforePc: before.pc,
        afterPc: after.pc,
        changed: before.pc !== after.pc,
        state: 'halted',
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  /** reset：真实 Tcl `reset <halt|run|init>`；不写 Flash/内存数据。 */
  async function resetImpl({ operationId, signal, timeoutMs, params = {} }) {
    const resetType = typeof params.resetType === 'string' ? params.resetType : '';
    if (!['halt', 'run', 'init'].includes(resetType)) {
      return failure('session/validation-failed', `不支持的 resetType ${resetType}`, {
        details: { reason: 'reset-type-unsupported', stage: 'preflight' },
      });
    }
    if (params.targetSelected !== true) {
      const selected = await selectCpu0({ operationId, signal, timeoutMs });
      if (selected !== null) return selected;
    }
    const reset = await sendCommand(`reset ${resetType}`, { operationId, signal, timeoutMs });
    if (reset.ok !== true) {
      targetStateUnknown = true;
      return reset;
    }
    const state = await targetStateOf({ operationId, signal: null, timeoutMs });
    if (state.ok !== true) {
      targetStateUnknown = true;
      return state.reply;
    }
    let pc = null;
    if (state.state === 'halted') {
      const reply = await sendCommand('reg pc', { operationId, signal: null, timeoutMs });
      if (reply.ok === true) {
        const parsed = parseRegister(reply.value, 'pc');
        if (parsed !== null) pc = parsed.value;
      }
    }
    const table = await sendCommand('targets', { operationId, signal: null, timeoutMs });
    const targets = table.ok === true ? parseTargetsOutput(table.value) : { names: [], states: {} };
    return {
      ok: true,
      value: {
        core: 0,
        resetType,
        state: state.state,
        pc,
        targets: targets.names,
        observedTargetStates: targets.states,
        targetStateUnknown,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  function withFlashPhase(reply, phase) {
    if (reply === null || typeof reply !== 'object' || reply.ok !== false) return reply;
    return {
      ...reply,
      error: {
        ...(reply.error ?? {}),
        details: { ...(reply.error?.details ?? {}), flashPhase: phase },
      },
    };
  }

  /**
   * OpenOCD Flash 编程。ESP32-S3 JTAG 走官方 `program_esp <file> <offset> [verify]`；
   * 通用 SWD 目标走 `flash write_image erase <file> <offset> bin`，可选
   * `flash verify_image <file> <offset> bin`。`targetSelected === true` 时不在命令前
   * await 选择目标，保证最终提交点调用后同步发出写命令。ESP 的 `program_esp` 用 echo
   * 输出日志并由后端按本次日志 delta 判定；SWD 的 `flash verify_image` 按真实 OpenOCD
   * `command_print` 语义返回本次 Tcl 回执（后端同时兼容本次新增日志证据）。
   */
  async function flashProgramImpl({ operationId, signal, timeoutMs, params = {} }) {
    if (params.timeoutMs !== undefined && (!Number.isInteger(params.timeoutMs) || params.timeoutMs <= 0)) {
      return failure('session/validation-failed', 'timeoutMs must be a positive integer', {
        details: { reason: 'flash-params-invalid', stage: 'preflight' },
      });
    }
    const limit = Number.isInteger(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : DEBUG_OPENOCD_FLASH_TIMEOUT_MS;
    if (!isSwdProfile) {
      let built;
      try {
        built = buildOpenOcdFlashProgramCommand(params);
      } catch (error) {
        return failure('session/validation-failed', error instanceof Error ? error.message : String(error), {
          details: { reason: 'flash-params-invalid', stage: 'preflight' },
        });
      }
      if (params.targetSelected !== true) {
        const selected = await selectCpu0({ operationId, signal, timeoutMs: limit });
        if (selected !== null) return selected;
      }
      const outputBefore = output();
      const reply = await sendCommand(built.command, { operationId, signal, timeoutMs: limit });
      if (reply.ok !== true) {
        targetStateUnknown = true;
        return withFlashPhase(reply, 'write');
      }
      return {
        ok: true,
        value: {
          profile,
          offset: built.offsetHex,
          verify: built.verify,
          output: typeof reply.value === 'string' ? reply.value : String(reply.value ?? ''),
          outputBefore,
          ...typeof operationId === 'string' ? { operationId } : {},
        },
      };
    }
    if (params.verify !== undefined && typeof params.verify !== 'boolean') {
      return failure('session/validation-failed', 'OpenOCD flash verify must be a boolean', {
        details: { reason: 'flash-params-invalid', stage: 'preflight' },
      });
    }
    let writeBuilt;
    let verifyBuilt = null;
    try {
      writeBuilt = buildOpenOcdSwdWriteCommand(params);
      if (params.verify !== false) verifyBuilt = buildOpenOcdSwdVerifyCommand(params);
    } catch (error) {
      return failure('session/validation-failed', error instanceof Error ? error.message : String(error), {
        details: { reason: 'flash-params-invalid', stage: 'preflight' },
      });
    }
    if (params.targetSelected !== true) {
      const selected = await selectCpu0({ operationId, signal, timeoutMs: limit });
      if (selected !== null) return selected;
    }
    const outputBefore = output();
    const writeReply = await sendCommand(writeBuilt.command, { operationId, signal, timeoutMs: limit });
    if (writeReply.ok !== true) {
      targetStateUnknown = true;
      return withFlashPhase(writeReply, 'write');
    }
    const writeOutput = typeof writeReply.value === 'string' ? writeReply.value : String(writeReply.value ?? '');
    if (verifyBuilt === null) {
      return {
        ok: true,
        value: {
          profile,
          offset: writeBuilt.offsetHex,
          verify: false,
          output: writeOutput,
          outputBefore,
          ...typeof operationId === 'string' ? { operationId } : {},
        },
      };
    }
    const verifyOutputBefore = output();
    const verifyReply = await sendCommand(verifyBuilt.command, { operationId, signal, timeoutMs: limit });
    if (verifyReply.ok !== true) {
      targetStateUnknown = true;
      return withFlashPhase(verifyReply, 'verify');
    }
    return {
      ok: true,
      value: {
        profile,
        offset: writeBuilt.offsetHex,
        verify: true,
        output: typeof verifyReply.value === 'string' ? verifyReply.value : String(verifyReply.value ?? ''),
        writeOutput,
        outputBefore,
        verifyOutputBefore,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  /** OpenOCD Flash 擦除：只按显式 address/size 发 `flash erase_address`，不猜整片范围。 */
  async function flashEraseImpl({ operationId, signal, timeoutMs, params = {} }) {
    let built;
    try {
      built = buildOpenOcdFlashEraseCommand(params);
    } catch (error) {
      return failure('session/validation-failed', error instanceof Error ? error.message : String(error), {
        details: { reason: 'flash-params-invalid', stage: 'preflight' },
      });
    }
    if (params.timeoutMs !== undefined && (!Number.isInteger(params.timeoutMs) || params.timeoutMs <= 0)) {
      return failure('session/validation-failed', 'timeoutMs must be a positive integer', {
        details: { reason: 'flash-params-invalid', stage: 'preflight' },
      });
    }
    const limit = Number.isInteger(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : DEBUG_OPENOCD_FLASH_TIMEOUT_MS;
    if (params.targetSelected !== true) {
      const selected = await selectCpu0({ operationId, signal, timeoutMs: limit });
      if (selected !== null) return selected;
    }
    const outputBefore = output();
    const reply = await sendCommand(built.command, { operationId, signal, timeoutMs: limit });
    if (reply.ok !== true) {
      targetStateUnknown = true;
      return withFlashPhase(reply, 'erase');
    }
    return {
      ok: true,
      value: {
        profile,
        offset: built.offsetHex,
        size: built.size,
        sizeHex: built.sizeHex,
        output: typeof reply.value === 'string' ? reply.value : String(reply.value ?? ''),
        outputBefore,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  async function listDebugRegisters({ kind, operationId, signal, timeoutMs }) {
    const command = kind === 'watchpoint' ? 'wp' : 'bp';
    const reply = await sendCommand(command, { operationId, signal, timeoutMs });
    if (reply.ok !== true) return { ok: false, reply };
    const addresses = parseAddressList(reply.value, kind === 'watchpoint' ? WP_ADDRESS_PATTERN : BP_ADDRESS_PATTERN);
    return { ok: true, addresses };
  }

  async function breakpointSetImpl({ operationId, signal, timeoutMs, params = {} }) {
    const address = typeof params.address === 'string' ? params.address.toLowerCase() : '';
    const length = Number.isInteger(params.length) ? params.length : 4;
    if (params.type !== undefined && params.type !== 'hw') {
      return failure('device/unsupported', '只允许硬件断点；软件断点会改写内存数据', {
        details: { reason: 'software-breakpoint-not-allowed', stage: 'preflight' },
      });
    }
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const reply = await sendCommand(`bp ${address} ${length} hw`, { operationId, signal, timeoutMs });
    if (reply.ok !== true) return debugCommandFailure(reply, { address, kind: 'breakpoint' });
    const listed = await listDebugRegisters({ kind: 'breakpoint', operationId, signal, timeoutMs });
    return {
      ok: true,
      value: {
        kind: 'breakpoint',
        address,
        length,
        type: 'hw',
        listed: listed.ok === true ? listed.addresses.includes(address) : null,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  async function breakpointRemoveImpl({ operationId, signal, timeoutMs, params = {} }) {
    const address = typeof params.address === 'string' ? params.address.toLowerCase() : '';
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const reply = await sendCommand(`rbp ${address}`, { operationId, signal, timeoutMs });
    if (reply.ok !== true) return debugCommandFailure(reply, { address, kind: 'breakpoint' });
    const listed = await listDebugRegisters({ kind: 'breakpoint', operationId, signal, timeoutMs });
    return {
      ok: true,
      value: {
        kind: 'breakpoint',
        address,
        removed: true,
        stillListed: listed.ok === true ? listed.addresses.includes(address) : null,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  async function watchpointSetImpl({ operationId, signal, timeoutMs, params = {} }) {
    const address = typeof params.address === 'string' ? params.address.toLowerCase() : '';
    const length = Number.isInteger(params.length) ? params.length : 4;
    const access = typeof params.access === 'string' ? params.access : 'w';
    if (!['r', 'w', 'a'].includes(access)) {
      return failure('session/validation-failed', `不支持的 watchpoint access ${access}`, {
        details: { reason: 'watchpoint-access-unsupported', stage: 'preflight' },
      });
    }
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const reply = await sendCommand(`wp ${address} ${length} ${access}`, { operationId, signal, timeoutMs });
    if (reply.ok !== true) {
      const mapped = debugCommandFailure(reply, { address, kind: 'watchpoint' });
      // 真实 OpenOCD 在硬件槽耗尽时可能返回空 Tcl 错误；按资源不足处理并保留日志尾巴。
      if (mapped === reply) {
        return failure('device/busy', 'OpenOCD watchpoint 设置失败（可能无可用硬件槽）', {
          details: { ...(reply.error?.details ?? {}), reason: 'no-free-slot', address, kind: 'watchpoint' },
        });
      }
      return mapped;
    }
    const listed = await listDebugRegisters({ kind: 'watchpoint', operationId, signal, timeoutMs });
    return {
      ok: true,
      value: {
        kind: 'watchpoint',
        address,
        length,
        access,
        listed: listed.ok === true ? listed.addresses.includes(address) : null,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  async function watchpointRemoveImpl({ operationId, signal, timeoutMs, params = {} }) {
    const address = typeof params.address === 'string' ? params.address.toLowerCase() : '';
    const selected = await selectCpu0({ operationId, signal, timeoutMs });
    if (selected !== null) return selected;
    const reply = await sendCommand(`rwp ${address}`, { operationId, signal, timeoutMs });
    if (reply.ok !== true) return debugCommandFailure(reply, { address, kind: 'watchpoint' });
    const listed = await listDebugRegisters({ kind: 'watchpoint', operationId, signal, timeoutMs });
    return {
      ok: true,
      value: {
        kind: 'watchpoint',
        address,
        removed: true,
        stillListed: listed.ok === true ? listed.addresses.includes(address) : null,
        ...typeof operationId === 'string' ? { operationId } : {},
      },
    };
  }

  async function closeImpl() {
    closing = true;
    connectWindowOpen = false;
    if (pending !== null) {
      if (STATE_CHANGING.has(pending.command)) targetStateUnknown = true;
      settlePending(cancelledResult({ operationId: pending.operationId, reason: 'close' }));
    }
    const graceful = socket !== null && linkFailed === null && exitInfo === null;
    if (graceful) {
      try {
        socket.write(`shutdown${DEBUG_OPENOCD_FRAME}`);
      } catch {
        // 连接已断；直接走 kill。
      }
    }
    let exited = exitInfo !== null || child === null;
    if (!exited) exited = await waitForExit(graceful ? closeGraceMs : 0);
    // N4：即使根进程已优雅退出，只要 Job 内还有残留孙进程也要走 forceKill 清理它们。
    let remainingInJob = await processTree.activeProcesses();
    if (exited && remainingInJob > 0) {
      // Windows Job 在根进程刚退出时 ActiveProcesses 可能短暂仍计 1；先给一个很短的对账窗口，
      // 避免把“正在退出的根进程”误判成残留孙进程而进入 forceKill（负载高时会误报关闭超时）。
      const settleDeadline = Date.now() + 100;
      while (remainingInJob > 0 && Date.now() < settleDeadline) {
        await new Promise((done) => { setTimeout(done, 10); });
        remainingInJob = await processTree.activeProcesses();
      }
    }
    if (!exited || remainingInJob > 0) exited = await forceKill({ rootAlreadyExited: exited });
    else await processTree.disposeHandle();
    destroySocket();
    startupTimer = dropTimer(startupTimer);
    decoder = null;
    if (startPromise !== null && startPromise.resolve !== null) {
      const resolveStart = startPromise.resolve;
      startPromise.resolve = null;
      resolveStart(failure('session/closed', 'OpenOCD 适配器已关闭', { details: { reason: 'adapter-closed' } }));
    }
    opened = false;
    const value = {
      closed: exited,
      tclPort,
      pid: child?.pid ?? null,
      exitCode: exitInfo?.code ?? null,
      targetStateUnknown,
      counters: { ...counters },
    };
    if (!exited) {
      return { ok: false, reason: 'process-kill-timeout', value };
    }
    return { ok: true, value: { ...value, alreadyClosed: false } };
  }

  let queuePending = 0;

  function enqueue(task) {
    queuePending += 1;
    const next = queue.then(task, task);
    queue = next.then(() => undefined, () => undefined);
    return next.then(
      (value) => { queuePending -= 1; return value; },
      (error) => { queuePending -= 1; throw error; },
    );
  }

  function normalizeRequestInput({
    id = null,
    operationId = null,
    method = '',
    params = {},
    signal = null,
    timeoutMs = requestTimeoutMs,
  } = {}) {
    const name = typeof method === 'string' ? method.trim() : '';
    const operationIdOf = typeof operationId === 'string' && operationId !== ''
      ? operationId
      : typeof id === 'string' && id !== '' ? id : undefined;
    if (!DEBUG_OPENOCD_METHODS.includes(name)) {
      return {
        ok: false,
        failure: failure('session/validation-failed', `未知 OpenOCD 调试方法 ${name}`, {
          details: { reason: 'unknown-method', method: name },
        }),
      };
    }
    return { ok: true, name, operationIdOf, params, signal, timeoutMs };
  }

  function executeNormalizedRequest({ name, operationIdOf, params, signal, timeoutMs }) {
    if (closing) return Promise.resolve(cancelledResult({ operationId: operationIdOf, reason: 'close' }));
    if (failed !== null) return Promise.resolve(failedFor(operationIdOf));
    if (signal?.aborted === true) {
      return forceKill().then(() => cancelledResult({ operationId: operationIdOf, reason: 'caller' }));
    }
    if (name === 'open') return openImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    // R3：第一次发出可能 halt 目标的命令后关闭连接期证据窗口；此后日志里的 halt 只记 haltObserved。
    if (CONNECT_WINDOW_END_METHODS.has(name)) connectWindowOpen = false;
    if (!opened) {
      return Promise.resolve(failure('device/unsupported', 'OpenOCD 会话尚未打开', { details: { reason: 'session-not-open' } }));
    }
    if (name === 'state') return stateImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'capture') return captureImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'live-read') return liveReadImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'halt') return haltImpl({ operationId: operationIdOf, signal, timeoutMs });
    if (name === 'resume') return resumeImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'step') return stepImpl({ operationId: operationIdOf, signal, timeoutMs });
    if (name === 'reset') return resetImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'breakpoint-set') return breakpointSetImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'breakpoint-remove') return breakpointRemoveImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'watchpoint-set') return watchpointSetImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'watchpoint-remove') return watchpointRemoveImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    if (name === 'flash-program') return flashProgramImpl({ operationId: operationIdOf, signal, timeoutMs, params });
    return flashEraseImpl({ operationId: operationIdOf, signal, timeoutMs, params });
  }

  /**
   * 常规请求：进入串行队列。
   *
   * @param {{
   *   id?: string | null,
   *   operationId?: string | null,
   *   method?: string,
   *   params?: object,
   *   signal?: AbortSignal | null,
   *   timeoutMs?: number,
   * }} input
   */
  function request(input = {}) {
    const normalized = normalizeRequestInput(input);
    if (!normalized.ok) return Promise.resolve(normalized.failure);
    return enqueue(() => executeNormalizedRequest(normalized));
  }

  /**
   * 最终设备提交点专用：队列空闲时同步开始执行请求（发送 Tcl 写命令发生在调用栈内、
   * 返回 Promise 之前），确保 Host 互斥与操作权复核到 socket.write 之间无异步间隙。
   * 队列忙时保守回落到普通串行 request。
   */
  function submit(input = {}) {
    const normalized = normalizeRequestInput(input);
    if (!normalized.ok) return Promise.resolve(normalized.failure);
    if (queuePending > 0 || pending !== null) return request(input);
    return executeNormalizedRequest(normalized);
  }

  /** 关闭只跑一份；openImpl 失败时也直接复用它，避免把自己排进同一条队列造成互等。 */
  function closeNow() {
    if (closePromise === null) closePromise = closeImpl();
    return closePromise;
  }

  function close() {
    return enqueue(() => closeNow());
  }

  function ownsPid(pid) {
    return child !== null && child.pid === pid;
  }

  return Object.freeze({ request, submit, close, stats, output, diagnostics, ownsPid });
}
