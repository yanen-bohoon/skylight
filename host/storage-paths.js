import os from 'node:os';
import path from 'node:path';

/**
 * Skylight 自有存储根的公共解析（§3.7）。
 *
 * 平台默认规则只在这里写一遍：
 * - Windows：`%LOCALAPPDATA%`（没设时 `~/AppData/Local`）下的 `skylight`；
 * - 其它平台：`$XDG_STATE_HOME`（没设时 `~/.local/state`）下的 `skylight`。
 *
 * `SKYLIGHT_HOME`（旧名 `IO_WORKBENCH_HOME` 兼容回退）覆盖时，它就是存储根本身：
 * `ssh/` 与 `logs/` 直接挂在它下面。发现文件 / `host.lock.json` 的目录
 * （`resolveHostDirectory`）仍沿用既有契约：覆盖时是 `<SKYLIGHT_HOME>/skylight`。
 *
 * 这里刻意不读 `DSH_HOME`：那是已退役的 DSH 插件层环境变量，不得再决定活路径。
 */

const HOST_DIRECTORY_NAME = 'skylight';

/** 显式配置的存储根（trim 后非空才算设置；未设置返回空串）。 */
function configuredStorageBase(env) {
  const primary = typeof env.SKYLIGHT_HOME === 'string' ? env.SKYLIGHT_HOME.trim() : '';
  if (primary !== '') return primary;
  // 旧名 IO_WORKBENCH_HOME 兼容回退：已部署的启动脚本/测试仍可能设置它；新名优先。
  const legacy = typeof env.IO_WORKBENCH_HOME === 'string' ? env.IO_WORKBENCH_HOME.trim() : '';
  return legacy;
}

/** 平台共享状态目录（`%LOCALAPPDATA%` / `$XDG_STATE_HOME`），不追加 `skylight`。 */
function platformStorageBase({ env, platform, home }) {
  if (platform === 'win32') {
    return typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== ''
      ? env.LOCALAPPDATA.trim()
      : path.join(home, 'AppData', 'Local');
  }
  return typeof env.XDG_STATE_HOME === 'string' && env.XDG_STATE_HOME.trim() !== ''
    ? env.XDG_STATE_HOME.trim()
    : path.join(home, '.local', 'state');
}

/**
 * 运行期目录的上一级（`%LOCALAPPDATA%` / `$XDG_STATE_HOME`），或显式配置的根。
 */
export function hostStorageBase({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const configured = configuredStorageBase(env);
  return configured !== '' ? configured : platformStorageBase({ env, platform, home });
}

/** 发现文件与 `host.lock.json` 的固定目录（契约 §3.7）。 */
export function resolveHostDirectory({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  return path.join(hostStorageBase({ env, platform, home }), HOST_DIRECTORY_NAME);
}

/**
 * SSH 档案 / 审计 / 终端存档与串口日志的共同存储根：`ssh` 与 `logs` 是它的直接子目录。
 * 默认（未设 `SKYLIGHT_HOME`）与发现文件同根：`%LOCALAPPDATA%\skylight\`。
 */
export function resolveStorageRoot({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const configured = configuredStorageBase(env);
  if (configured !== '') return configured;
  return path.join(platformStorageBase({ env, platform, home }), HOST_DIRECTORY_NAME);
}
