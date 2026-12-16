/**
 * 烧录工具的字段级契约（L0，只依赖 L0）。
 *
 * 动作层（`host/actions.js`）、烧录实现（`host/flash-tool.js`）与 MCP 面（`host/mcp-face.js`）
 * 都读这一份定义：谁想知道烧录能收哪些字段，都是 import 这里，不再各自手抄一张表。
 */
import { DEFAULT_BAUD_RATE } from './serial-open-options.js';

const DEFAULT_TIMEOUT_MS = 60000;

/** 烧录动作枚举：顺序与 `TOOL_ACTIONS` / `flash-tool` 的错误文案保持一致。 */
export const FLASH_ACTION_VALUES = Object.freeze(['probe', 'plan', 'flash', 'erase']);

export const FLASH_TOOL_DESCRIPTION = 'Download firmware to an ESP32 device through the Host shared serial session: probe the chip, build a plan, flash a raw .bin image to an explicit offset (for example, flash to COM19 at 0x10000), or erase flash. Supported firmware format: raw .bin, one raw binary .bin image passed to esptool write_flash with an explicit offset; .elf, .hex, Intel HEX conversion, partition merging and offset inference are not supported. The tool validates the explicit firmware, port, chip and offset, suspends the shared Serial Log session while esptool runs, streams esptool output into the same log, and resumes the original session with its log lines and cursor intact afterwards. verify defaults to true; verify:false requests esptool verification to be skipped by passing --no-verify and reports verification:"skipped"; an esptool without --no-verify support fails with flash/invalid-plan. There is no separate Host reset option: esptool\'s default post-operation reset behavior applies, then the Host reopens the shared session. Requires an active Host serial session in the caller\'s project (portPath defaults to that session\'s path) and never opens a second COM handle. Example: serial_flash({project:"C:\\\\work\\\\demo", action:"plan", firmwarePath:"C:\\\\build\\\\app.bin", offset:"0x10000"}) → {ok:true, action:"plan", port:"COM19", firmware:{path,size,sha256}, verify:true, ...}; then serial_flash({project:"C:\\\\work\\\\demo", action:"flash", portPath:"COM19", firmwarePath:"C:\\\\build\\\\app.bin", offset:"0x10000"}) → {ok:true, action:"flash", verification:"passed", ...}.';

export const FLASH_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: FLASH_ACTION_VALUES,
      description: 'probe detects an attached chip; plan builds a verified flashing plan without writing; flash writes approved firmware; erase erases approved flash.',
    },
    portPath: {
      type: 'string',
      description: 'Serial port path, such as COM7. Defaults to the active Serial Log session path.',
    },
    firmwarePath: {
      type: 'string',
      description: 'Explicit path to a user-provided or build-artifact firmware file. Required for plan and flash.',
    },
    offset: {
      type: 'string',
      description: 'Explicit flash offset supplied by the user or build configuration. Never inferred. Required for plan and flash.',
    },
    expectedChip: {
      type: 'string',
      description: 'Expected esptool chip name, for example esp32s3. Required for a mismatch check when provided.',
    },
    baudRate: {
      type: 'integer',
      default: DEFAULT_BAUD_RATE,
      description: `Serial baud rate used by esptool. Defaults to ${DEFAULT_BAUD_RATE}.`,
    },
    verify: {
      type: 'boolean',
      default: true,
      description: 'Run esptool write verification when true (default). When false, pass --no-verify to esptool and report verification:"skipped"; an esptool without --no-verify support fails with flash/invalid-plan.',
    },
    timeoutMs: {
      type: 'integer',
      default: DEFAULT_TIMEOUT_MS,
      description: 'Maximum process runtime in milliseconds. Defaults to 60000.',
    },
    waitForDeviceMs: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Wait up to this many milliseconds for an offline intermittent device to come online before flashing. 0 fails immediately with device/offline.',
    },
  },
});
