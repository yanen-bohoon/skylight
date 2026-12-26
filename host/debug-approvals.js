/**
 * 零人工审批：历史 debug.approval 人工台账入口已停用。
 *
 * 旧 debug-approvals.json / debug-grants.json 与审计文件保持原样，不清理、不改写；
 * 本模块只保留不可用的工厂，避免旧调用方把人工审批重新引入授权路径。
 */
export function createDebugApprovals() {
  return Object.freeze({
    decide: async () => ({
      ok: false,
      error: { code: 'host/unauthorized', message: '人工审批入口已停用；授权由 Host 项目作用域自动判定' },
    }),
    grants: () => [],
  });
}
