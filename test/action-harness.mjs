import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';

/**
 * 动作面测试夹具：真 `createActionDispatcher` + 真 `ClientRegistry`。
 *
 * 旧扁平 RPC（`host/rpc.js`）删除后，原来走 `createSerialLogRpcHandler(endpoint, payload)`
 * 的用例统一改走冻结动作面：令牌决定作用域、参数表在入口校验一次、处理器收 `{scope}`。
 * 这里只做装配，不替任何用例解释字段。
 */

/** 43 字符 base64url 的假 root token（与主机生成的形状一致）。 */
export const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 17 + 11) & 0xff))
  .toString('base64url');

/**
 * @param {{
 *   services?: object,
 *   bindings?: object,
 *   rootToken?: string,
 *   clients?: ClientRegistry,
 * }} [options]
 */
export function actionHarness({ services = {}, bindings = {}, rootToken = ROOT_TOKEN, clients, now, controlAuthorizer, updateActivity } = {}) {
  const clientRegistry = clients ?? new ClientRegistry({ rootToken });
  const dispatcher = createActionDispatcher({
    clientRegistry,
    services,
    bindings,
    ...(typeof now === 'function' ? { now } : {}),
    ...(controlAuthorizer === undefined ? {} : { controlAuthorizer }),
    ...(updateActivity === undefined ? {} : { updateActivity }),
  });

  /** 项目级令牌：`cli` 只作分类，读 `logs.*` / 串口动作与 mcp 同权。 */
  const tokenForProject = (projectKey, kind = 'cli') => {
    if (projectKey === undefined || projectKey === null) return clientRegistry.rootToken;
    return clientRegistry.register({ kind, projectKey }).token;
  };

  const call = (action, params = {}, options = {}) => dispatcher.dispatch(
    {
      action,
      params,
      client: { kind: 'shell', pid: 1, ...(options.client ?? {}) },
    },
    { token: options.token ?? clientRegistry.rootToken },
  );

  /**
   * Host 内部动作（批次 1A `runs.*`）：同一分派器、同一令牌/信封，但不经过 `/rpc`
   * 的公开动作表。阶段 4 起 `devices.*` 不再走这里（见 `callShell`）。
   */
  const callInternal = (action, params = {}, options = {}) => dispatcher.dispatchInternal(
    {
      action,
      params,
      client: { kind: 'shell', pid: 1, ...(options.client ?? {}) },
    },
    { token: options.token ?? clientRegistry.rootToken },
  );

  /**
   * 壳专用能力（阶段 4 `devices.list` / `devices.state`）：与 `/rpc` 的壳分派口同一
   * 条管线。默认 root token + `client.kind:'shell'`；传项目令牌会得到 `host/unauthorized`。
   */
  const callShell = (action, params = {}, options = {}) => dispatcher.dispatchShell(
    {
      action,
      params,
      client: { kind: 'shell', pid: 1, ...(options.client ?? {}) },
    },
    { token: options.token ?? clientRegistry.rootToken },
  );

  return { clients: clientRegistry, dispatcher, tokenForProject, call, callInternal, callShell };
}
