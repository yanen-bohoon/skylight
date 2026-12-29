/**
 * 烧录工具的字段级契约（L0，只依赖 L0）。
 *
 * 动作层（`host/actions.js`）、烧录实现（`host/flash-tool.js`）与 MCP 面（`host/mcp-face.js`）
 * 都读这一份定义：谁想知道烧录能收哪些字段，都是 import 这里，不再各自手抄一张表。
 */
import { DEFAULT_BAUD_RATE } from './serial-open-options.js';

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_RESET_TIMEOUT_MS = 15000;
const DEFAULT_RESUME_TIMEOUT_MS = 15000;

/** 烧录动作枚举：顺序与 `TOOL_ACTIONS` / `flash-tool` 的错误文案保持一致。 */
export const FLASH_ACTION_VALUES = Object.freeze(['probe', 'plan', 'flash', 'erase', 'reset', 'history']);

/** 固件格式枚举。 */
export const FLASH_FORMAT_VALUES = Object.freeze(['auto', 'bin', 'elf']);

export const FLASH_TOOL_DESCRIPTION = 'Flash ESP32 BIN/ELF via the caller\'s persistent session: probe/plan/flash/erase/reset/history. Explicit devSessionId pins a serial session in the caller project; sha256 checked before execution; ELF is confirmed by project flash config or explicit layout + partition table, converted offline by elf2image into one complete app image for the confirmed app partition, and offset is rejected for ELF; BIN may bind verifiable sourceElf provenance + layout. Reports executed, exitCode/output, verification, device axis and outcome; retry.auto is always false. Example: serial_flash({devSessionId:"s1",action:"plan",firmwarePath:"f.bin",offset:"0x10000"}) → {ok,action,port}.';

export const FLASH_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: FLASH_ACTION_VALUES,
      description: 'probe detects chip; plan builds a checked plan without writing; flash writes firmware; erase erases flash; reset sends an independent hard reset; history lists saved flash records.',
    },
    portPath: {
      type: 'string',
      description: 'Optional explicit COM port of the target session; must match devSessionId.',
    },
    devSessionId: {
      type: 'string',
      description: 'Explicit DevSession id in the caller project; pins the target. Required for target actions.',
    },
    firmwarePath: {
      type: 'string',
      description: 'Explicit firmware path (raw .bin or .elf). Required for plan/dryRun/flash.',
    },
    offset: {
      type: 'string',
      description: 'Explicit flash offset for BIN only; never inferred. Rejected for ELF.',
    },
    format: {
      type: 'string',
      enum: FLASH_FORMAT_VALUES,
      description: 'auto detects ELF magic vs raw bin; bin/elf force the format.',
    },
    dryRun: {
      type: 'boolean',
      description: 'Validate firmware and build the plan without touching a port or device.',
    },
    sha256: {
      type: 'string',
      description: 'Expected SHA-256 of the firmware file; mismatch is rejected before any process or device call.',
    },
    expectedSha256: {
      type: 'string',
      description: 'Alias of sha256.',
    },
    expectedChip: {
      type: 'string',
      description: 'Expected esptool chip name, e.g. esp32s3.',
    },
    baudRate: {
      type: 'integer',
      default: DEFAULT_BAUD_RATE,
      description: `esptool baud rate. Default ${DEFAULT_BAUD_RATE}.`,
    },
    verify: {
      type: 'boolean',
      default: true,
      description: 'false omits --verify and reports verification:"skipped"; rejected if esptool lacks --verify.',
    },
    timeoutMs: {
      type: 'integer',
      default: DEFAULT_TIMEOUT_MS,
      description: `Max esptool execution runtime in ms. Default ${DEFAULT_TIMEOUT_MS}.`,
    },
    waitForDeviceMs: {
      type: 'integer',
      default: 0,
      description: 'Max ms to wait for an offline device before flashing (0 fails device/offline), and to wait for post-command recovery.',
    },
    resetAfter: {
      type: ['boolean', 'string'],
      enum: [false, 'hard'],
      description: 'false (default) leaves reset to esptool default; "hard" performs an independent Host hard reset after the command.',
    },
    bootLogMs: {
      type: 'integer',
      description: 'Max ms to capture bounded boot log lines after reset (0 disables capture).',
    },
    resetTimeoutMs: {
      type: 'integer',
      description: `Independent reset/re-enumeration timeout in ms for action:"reset" and resetAfter:"hard". Default ${DEFAULT_RESET_TIMEOUT_MS}.`,
    },
    resumeTimeoutMs: {
      type: 'integer',
      description: `Max ms to wait for the serial session to resume after esptool. Default ${DEFAULT_RESUME_TIMEOUT_MS}.`,
    },
    layout: {
      type: 'object',
      description: 'Explicit verifiable flash layout: { partitionTablePath, flashSize, chip?, flashMode?, flashFreq?, partitionTableOffset?, appPartition?, appOffset? }.',
    },
    sourceElf: {
      type: 'object',
      description: 'BIN source ELF provenance binding: { path, sha256?, size?, partition?: { label, offset, size }, generator: { tool, version?, command?, args? } }.',
    },
    summary: {
      type: 'boolean',
      description: 'Opt-in compact result: trims stdout/stderr and bootLog lines while keeping cursor/readback references; never deletes raw session logs or flash records.',
    },
  },
  // 逐 action 目标要求：probe/plan/flash/erase/reset 必须显式 devSessionId；history 可省。
  // 分支不封闭 additionalProperties，其余字段仍只由顶层 properties 约束。
  oneOf: [
    ...FLASH_ACTION_VALUES.filter((action) => action !== 'history')
      .map((action) => ({
        properties: { action: { const: action } },
        required: ['devSessionId'],
      })),
    { properties: { action: { const: 'history' } } },
  ],
});
