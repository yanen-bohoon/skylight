import { ACTION_NAMES } from '../../host/protocol.js';

/**
 * 壳（独立主机）的模型服务表。
 *
 * 面板的模型说的是 DSH 路由方言（`serialLog/session/list` 那一套，宿主是 `index.js` 的
 * 26 条遗留路由）；独立主机只认 §4.4 的 39 个冻结动作。这张表是两边的**唯一**翻译处：
 *
 * - 名字按族表挑（G4：动作名只住在 `host/protocol.js`，这里不抄字面量）；
 * - 参数与返回值形状本来就一致——两边背后是同一批服务、同一份会话投影，所以这里只做
 *   换名，不重新解释字段；
 * - 「当前会话」没有一比一动作，由 `sessions.list` 的 `active` 补出来。
 *
 * 作用域由令牌给（壳持 root token → global；项目级令牌只能是绑定项目），这张表不替
 * 调用方声明 scope，也不放宽它——模型发来的 `scopeLevel` 等提示键冻结动作会忽略。
 */

/** 契约里没有这个动作就装配期直接炸：别让它变成每次调用一条静默的失败回包。 */
const actionNameOf = (family, suffix) => {
  const name = (ACTION_NAMES[family] ?? []).find(action => action.endsWith(suffix));
  if (typeof name !== 'string' || name === '') {
    throw new Error(`host-service-map: no ${family} action ends with "${suffix}"`);
  }
  return name;
};

/**
 * 按接缝建一张模型服务表（`SerialLogModel` 的选项里与 RPC 有关的那一半）。
 *
 * @param {object} rpcFace
 *   `lib/transport.js` 的接缝（带 `rpc(action, params, options)`）；信封、取消与错误
 *   映射都由它负责，这里只挑动作名。
 * @returns {object} `listSessions` / `openSession` / `closeSession` / `writeSession` 等。
 */
export function shellModelServices(rpcFace) {
  if (rpcFace === null || typeof rpcFace !== 'object' || typeof rpcFace.rpc !== 'function') {
    throw new TypeError('shellModelServices 需要带 rpc() 的接缝对象');
  }
  const bounded = action => (request, signal) => rpcFace.rpc(
    action,
    request !== null && typeof request === 'object' ? request : {},
    signal === undefined ? {} : { signal },
  );

  const listSessions = bounded(actionNameOf('SESSIONS', '.list'));

  /**
   * 没有 `sessions.current` 这个动作：列表里的 `active` 就是主机的选择（`sessions.activate`
   * 记在动作层的活动表里），从同一份 `sessions.list` 里取那一条。空列表时是 `session:null`，
   * 与遗留路由的 `session/current` 同形。
   */
  const getCurrentSession = async (request, signal) => {
    const listed = await listSessions(
      request !== null && typeof request === 'object' ? request : {},
      signal,
    );
    if (listed === null || typeof listed !== 'object' || listed.ok !== true) return listed;
    const value = listed.value !== null && typeof listed.value === 'object' ? listed.value : {};
    const sessions = Array.isArray(value.sessions) ? value.sessions : [];
    return {
      ok: true,
      value: {
        projectKey: typeof value.projectKey === 'string' ? value.projectKey : null,
        session: sessions.find(entry => entry !== null && typeof entry === 'object' && entry.active === true) ?? null,
      },
    };
  };

  return {
    listSessions,
    getCurrentSession,
    openSession: bounded(actionNameOf('SERIAL', '.open')),
    closeSession: bounded(actionNameOf('SESSIONS', '.close')),
    writeSession: bounded(actionNameOf('SERIAL', '.write')),
    sshTerminalOpen: bounded(actionNameOf('SSH', '.open')),
    terminalInput: bounded(actionNameOf('SSH', '.write')),
    terminalResize: bounded(actionNameOf('SSH', '.resize')),
    // 面板说的「把这条 SSH 标签设为当前」就是冻结动作里的会话激活：同一张活动表。
    terminalActive: (request, signal) => rpcFace.rpc(
      actionNameOf('SESSIONS', '.activate'),
      { sessionId: request !== null && typeof request === 'object' && typeof request.sessionId === 'string' ? request.sessionId : null },
      signal === undefined ? {} : { signal },
    ),
    terminalArchive: bounded(actionNameOf('LOGS', '.archive.get')),
    terminalArchiveNow: bounded(actionNameOf('LOGS', '.archive.now')),
    sshProfilesList: bounded(actionNameOf('RETIRED', '.profiles.list')),
    sshProfileUpdate: bounded(actionNameOf('RETIRED', '.profiles.update')),
    sshProfileRepair: bounded(actionNameOf('RETIRED', '.profiles.repair')),
    sshProfileRotate: bounded(actionNameOf('RETIRED', '.profiles.rotate')),
    sshProfileDelete: bounded(actionNameOf('RETIRED', '.profiles.delete')),
    guardGet: bounded(actionNameOf('RETIRED', '.guard.get')),
    guardSet: bounded(actionNameOf('RETIRED', '.guard.set')),
    listLogSessions: bounded(actionNameOf('LOGS', '.sessions')),
    pruneLogs: bounded(actionNameOf('LOGS', '.prune')),
    readLogPage: bounded(actionNameOf('LOGS', '.read')),
    logSettings: bounded(actionNameOf('LOGS', '.settings')),
  };
}
