/**
 * 串口端口目录驱动（F7 迁移样例，item 103）。
 *
 * 41 个公开动作里的端口列表从 `host/actions.js` 迁移到这里，由能力声明提供参数表
 * 与处理函数；动作名、请求/返回/错误码/权限/审计与 main `174b45f` 逐字相同
 * （差分测试见 `test/ports-differential.test.mjs`）。MCP 面没有为它新增工具：
 * `serial_list` 仍映射 `sessions.list`，本能力 `mcp: null`。
 *
 * 驱动特有的安全判定（`inUse` 只认真正占口的四种状态、占用判定读全机）留在本文件；
 * 公共契约层不认识端口、COM 口或会话状态。
 */

import { ACTION_NAMES } from '../protocol.js';
import { GLOBAL_SCOPE } from '../project-scope.js';
import { errorMessage, failure } from '../operation-result.js';
import { defineCapability, defineDriver } from '../driver-contract.js';

/**
 * 端口列表的动作名（§4.4 F）。按名字在族里挑，不按下标：族表重排/扩容不会让
 * 能力声明静默指向另一个动作。名字本身只来自 `protocol.js`（G4）。
 */
const PORT_LIST_ACTION = ACTION_NAMES.RETIRED.find(
  (name) => name.startsWith('ports') && name.endsWith('.list'),
);
if (PORT_LIST_ACTION === undefined) {
  throw new TypeError('serial-port-catalog: the port-list action is not in the frozen action table');
}

const ok = (value) => ({ ok: true, value });

export const portCatalogCapability = defineCapability({
  name: 'port-catalog.read',
  title: 'Machine-wide serial port catalog',
  action: PORT_LIST_ACTION,
  params: {
    // §4.4 F：这个动作没有参数；`checks` 为空表，保持入口逐字兼容（未知参数与旧行为一样被忽略）。
    schema: { type: 'object', properties: {}, required: [] },
    checks: {},
  },
  result: {
    type: 'object',
    required: ['ports'],
    properties: {
      ports: {
        type: 'array',
        items: {
          type: 'object',
          required: ['path', 'inUse'],
          additionalProperties: true,
          properties: {
            path: { type: 'string' },
            inUse: { type: 'boolean' },
          },
        },
      },
    },
  },
  // 影响范围：读全机会话的占用事实，但不返回任何会话内容；不读写日志。
  impact: { scope: 'global', sessions: 'serial', logs: 'none' },
  resources: { transports: ['serial'], exclusive: false },
  // 唯一既有入口是壳/面板；MCP 与 CLI 都没有这个动作的命令。
  entries: ['shell'],
  // 前端接口是只读映射：`client-src/lib/transport.js` 的 PORT_LIST_ACTION。
  front: { action: PORT_LIST_ACTION },

  /**
   * `ports.list`（§4.4 F）：`inUse` 判据不变——只有真正占着端口的四种状态才算。
   *
   * **为什么这里读全机**（评审复核项 2，记录在案）：`inUse` 回答的是"这个 COM 口现在被**本机**
   * 的哪个会话占着"，是物理事实；另外 `serial.open` 的 `session/already-active` 判定本来也是
   * 全机的（`host/serial-service.js` 的 `open` 用 `GLOBAL_SCOPE` 查占口）。而端口列表本身是
   * 主机硬件清单、不含任何会话内容——所以这里返回的只有 `{path, inUse}`，不夹带项目、名字或
   * 端点；调用方拿不到别的项目的任何东西，**不构成越权**。会话内容（`sessions.list`、
   * `host.status`、`logs.*`）仍一律用令牌现取的作用域。
   */
  handler: async (ctx) => {
    const catalog = ctx.services.catalog;
    if (catalog === null || typeof catalog?.list !== 'function') return failure('port/list-failed', 'No port catalog is available');
    let ports;
    try {
      ports = await catalog.list({ signal: ctx.signal, peer: null });
    } catch (error) {
      // 列端口失败是领域失败，不是 host/internal（旧扁平 RPC 的 `port/list-failed`）。
      return failure('port/list-failed', errorMessage(error));
    }
    const holdingStates = new Set(['connected', 'connecting', 'flashing', 'resuming']);
    const sessions = typeof ctx.services.sessions?.listSessions === 'function'
      ? ctx.services.sessions.listSessions({ scope: GLOBAL_SCOPE })
      : [];
    const busy = new Set();
    for (const info of Array.isArray(sessions) ? sessions : []) {
      if (info?.transport === 'ssh' || !holdingStates.has(info?.state)) continue;
      if (typeof info.path === 'string' && info.path !== '') busy.add(info.path);
    }
    return ok({ ports: (Array.isArray(ports) ? ports : []).map((port) => ({ ...port, inUse: busy.has(port.path) })) });
  },
});

export const serialPortCatalogDriver = defineDriver({
  id: 'serial-port-catalog',
  title: 'Serial port catalog',
  description: 'Exposes the machine-wide serial port list as a read-only capability.',
  capabilities: [portCatalogCapability],
});
