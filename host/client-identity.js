/**
 * 验证后的客户端身份与能力（F1：身份裁定统一入口）。
 *
 * 权限**只**由令牌决定：root token（发现文件里那把，只有壳/启动器/独立 CLI 拿得到）
 * 可以声明 `shell`（人类面板）；项目级令牌的登记记录（`/client/register` 时定死
 * `kind`）决定它的有效种类，请求体里的 `client.kind` 只是展示提示，不能把项目令牌
 * 变成 `shell`，也不能让它获得任何人类能力。
 *
 * 处理器只读 `identity.capabilities` 判权限/人机守卫，不再读 `body.client.kind`。
 * 审计仍保留 verified actor（来自 `identity.kind`/`identity.actor`）与可选展示标签
 * （调用方给的 `client.name`）。
 *
 * L0：只 import `protocol.js` 的冻结常量。
 */

import { CLIENT_KINDS } from './protocol.js';

/** 人类面板（root + shell）的能力。只有 root token 能拿到这一份。 */
export const HUMAN_CAPABILITIES = Object.freeze({
  shutdownHost: true,
  humanTerminalInput: true,
  agentWriteAudit: false,
  mcpProjectHint: false,
});

/** Agent 侧（root+cli、项目 cli）的能力。 */
export const AGENT_CAPABILITIES = Object.freeze({
  shutdownHost: false,
  humanTerminalInput: false,
  agentWriteAudit: true,
  mcpProjectHint: false,
});

/** MCP 项目令牌的能力：agent 侧，且必须带匹配的 projectKey 提示。 */
export const MCP_CAPABILITIES = Object.freeze({
  shutdownHost: false,
  humanTerminalInput: false,
  agentWriteAudit: true,
  mcpProjectHint: true,
});

/**
 * 种类 → 能力。
 *
 * `shell` 只在 `root === true` 时拿到人类能力；非 root 的 shell 声明一律不认（调用方
 * 在 `resolveClientIdentity` 里直接拒绝）。
 *
 * @param {string} kind
 * @param {{ root?: boolean }} [options]
 */
export function capabilitiesForKind(kind, { root = false } = {}) {
  if (kind === 'shell') return root ? HUMAN_CAPABILITIES : AGENT_CAPABILITIES;
  if (kind === 'mcp') return MCP_CAPABILITIES;
  return AGENT_CAPABILITIES;
}

/**
 * 由已验证的令牌作用域 + 登记记录 + 请求体提示解析出有效身份。
 *
 * - root token（`scope.level === 'global'` 且 `record === null`）：信任其声明的种类；
 *   只有它能得到 `shell`（人类）；声明 `cli`/`mcp` 仍是 agent 侧。
 * - 项目级令牌：有效种类**恒等于登记记录的 kind**（`shell` 记录不是 root，直接拒绝）；
 *   请求体 `claimedKind` 只留在 `displayKind` 作展示提示。
 *
 * @param {{ scope?: object, record?: object | null, claimedKind?: unknown }} input
 * @returns {Readonly<{ kind: string, actor: 'human'|'agent', root: boolean, capabilities: object, displayKind: string }> | null}
 */
export function resolveClientIdentity({ scope, record, claimedKind } = {}) {
  if (claimedKind !== undefined && !CLIENT_KINDS.includes(claimedKind)) return null;
  if (scope?.level === 'global' && (record === null || record === undefined)) {
    if (!CLIENT_KINDS.includes(claimedKind)) return null;
    const kind = claimedKind;
    return Object.freeze({
      kind,
      actor: kind === 'shell' ? 'human' : 'agent',
      root: true,
      capabilities: capabilitiesForKind(kind, { root: true }),
      displayKind: kind,
    });
  }
  if (record === null || record === undefined || typeof record !== 'object') return null;
  // 只有 root token 才能认 shell；项目级令牌（哪怕记录里写了 shell）不能获得人类身份。
  if (record.kind === 'shell' || !CLIENT_KINDS.includes(record.kind)) return null;
  const kind = record.kind;
  return Object.freeze({
    kind,
    actor: 'agent',
    root: false,
    capabilities: capabilitiesForKind(kind, { root: false }),
    displayKind: typeof claimedKind === 'string' ? claimedKind : kind,
  });
}

/** 主机内部已知的人类身份（只用于组合根自身的关闭收尾，不是来自请求体）。 */
export const ROOT_SHELL_IDENTITY = Object.freeze({
  kind: 'shell',
  actor: 'human',
  root: true,
  capabilities: HUMAN_CAPABILITIES,
  displayKind: 'shell',
});
