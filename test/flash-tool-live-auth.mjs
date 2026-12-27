/**
 * 单测替身：直接调用 flash-tool 的测试没有 Host 分派器，显式注入一个仅测试用的
 * operation 级活体授权回调（等价于生产 runSerialFlash 传入的 FLASH_LIVE_AUTH）。
 * 生产入口不经过本文件；缺回调的生产路径由 flash-tool 自身 fail-closed。
 */
import { createSerialFlashTool as createRealSerialFlashTool } from '../host/flash-tool.js';
import { FLASH_LIVE_AUTH } from '../host/actions.js';

export function createSerialFlashTool(options = {}) {
  const tool = createRealSerialFlashTool(options);
  const execute = tool.execute.bind(tool);
  return {
    ...tool,
    execute(args, exec = {}) {
      const context = exec !== null && typeof exec === 'object' ? exec : {};
      if (typeof context[FLASH_LIVE_AUTH] === 'function') return execute(args, context);
      return execute(args, {
        ...context,
        [FLASH_LIVE_AUTH]: async (_request, options = null) => {
          if (typeof options?.finalSubmit === 'function') {
            return { ok: true, finalResult: options.finalSubmit({ ok: true }) };
          }
          return { ok: true };
        },
      });
    },
  };
}
