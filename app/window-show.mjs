import { failure } from '../host/operation-result.js';
import { TIMEOUTS } from '../host/protocol.js';

/**
 * `host.window.show` 的 30s 去抖实现（§4.3 M7 / §4.4 A）。
 *
 * B7 入口切换：这份实现原来住在 `shell/main.mjs`，但 Host（`app/main.mjs`）在
 * `--shell=auto` 下也要用它，静态 import 整个壳会把 Electron 前端带进安装产物。
 * 现在实现放在 `app/`，壳只 re-export；Host 与壳共用同一份，不复制。
 */

/** spawn 失败时的失败码（§4.3 表末行）。 */
export const SHELL_FAILED_CODE = 'host/shell-failed';

/**
 * @param {{
 *   shellState: () => ({attached?: boolean, pid?: number|null, windowOpen?: boolean}),
 *   spawnShell: (options: {reason: string}) => Promise<{show?: () => void} | null | undefined>,
 *   now?: () => number,
 *   debounceMs?: number,
 *   attached?: () => boolean,
 *   liveWindow?: () => ({ focus?: () => void } | null),
 *   warn?: (message: string) => void,
 * }} options
 */
export function createWindowShow({
  shellState,
  spawnShell,
  now = Date.now,
  debounceMs = TIMEOUTS.WINDOW_SPAWN_DEBOUNCE_MS,
  attached = () => false,
  liveWindow = () => null,
  warn = () => {},
}) {
  let lastSpawnAt = null;
  const answer = (spawned) => ({ ok: true, value: { ...shellState(), spawned } });
  return Object.freeze({
    async show() {
      // 已 attached（或壳自己的窗口已经开着）：置前一次，`spawned:false`——这里不许再拉一个窗口。
      if (shellState().attached === true || attached() === true) {
        liveWindow()?.focus?.();
        return answer(false);
      }
      const at = now();
      if (lastSpawnAt !== null && at - lastSpawnAt < debounceMs) return answer(false);
      lastSpawnAt = at;
      try {
        const shell = await spawnShell({ reason: 'window-show' });
        shell?.show?.();
        return answer(true);
      } catch (error) {
        warn(`[shell] 窗口拉起失败：${error?.message ?? error}`);
        return failure(SHELL_FAILED_CODE, `窗口拉起失败：${error?.message ?? error}`);
      }
    },
    lastSpawnAt: () => lastSpawnAt,
  });
}
