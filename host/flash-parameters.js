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

export const FLASH_TOOL_DESCRIPTION = 'Download firmware raw .bin to the caller\'s persistent session: probe, plan, flash to COM19 at 0x10000, or erase. required sessionId pins the target; optional portPath must match it; --no-verify; suspend/resume, default reset. Results separate executed (whether esptool ran), exitCode/output, and sessionRecovery (state/path/recovered/pending); exit code 0 is not proof the device is online or verified, and an executed flash/erase must never be retried automatically. Example: serial_flash({project:"d",sessionId:"serial-1",action:"plan",firmwarePath:"f",offset:"0x10000"}) → {ok,action,port,verify}.';

export const FLASH_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['action', 'sessionId'],
  properties: {
    action: {
      type: 'string',
      enum: FLASH_ACTION_VALUES,
      description: 'probe detects chip; plan builds a checked plan without writing; flash writes firmware; erase erases flash.',
    },
    portPath: {
      type: 'string',
      description: 'Optional explicit COM port of the target session; must match sessionId.',
    },
    sessionId: {
      type: 'string',
      description: 'Required explicit session id in the caller project; pins the target.',
    },
    firmwarePath: {
      type: 'string',
      description: 'Explicit raw .bin path. Required for plan and flash.',
    },
    offset: {
      type: 'string',
      description: 'Explicit flash offset; never inferred. Required for plan and flash.',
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
      description: 'false passes --no-verify and reports verification:"skipped".',
    },
    timeoutMs: {
      type: 'integer',
      default: DEFAULT_TIMEOUT_MS,
      description: `Max process runtime in ms. Default ${DEFAULT_TIMEOUT_MS}.`,
    },
    waitForDeviceMs: {
      type: 'integer',
      minimum: 0,
      default: 0,
      description: 'Max ms to wait for an offline device before flashing (0 fails device/offline), and to wait for the session to recover after an executed command.',
    },
  },
});
