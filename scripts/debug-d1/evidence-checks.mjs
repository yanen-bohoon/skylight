/**
 * D1/D3 证据校验器（供 `validate-evidence.mjs` 与 `negatives.mjs` 共用）。
 *
 * 只读证据 JSON，不启动 Host、不碰设备。拒绝的五类是设计中点名的"空测/冒充"：
 * 1. 模拟结果冒充实机（`realDeviceVerified:true` 或六轴来源不是 `sim:debug`）；
 * 2. 关闭/默认关闭后仍有会话、计时器、监听或进程；
 * 3. 同一 operation id 没有贯穿进度/取消/关闭；
 * 4. 证据里出现 root token 或任何 `token` 字段；
 * 5. 第 13 个 MCP 工具/公开动作在未批准时被写成已通过。
 */

export const D1_OPERATION_ID = 'op-d1-e2e-run';
export const MCP_BUDGET_BYTES = 12 * 1024;

const hasTokenField = (value, path = '$') => {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = hasTokenField(value[index], `${path}[${index}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (/token/i.test(key)) return `${path}.${key}`;
      const found = hasTokenField(child, `${path}.${key}`);
      if (found !== null) return found;
    }
  }
  return null;
};

const zeroStats = (stats) => stats !== null && typeof stats === 'object'
  && stats.sessions === 0 && stats.timers === 0 && stats.listeners === 0 && stats.processes === 0
  && (stats.pending === undefined || stats.pending === 0);

export function validateE2E(evidence) {
  const problems = [];
  const warnings = [];
  if (evidence === null || typeof evidence !== 'object') return { ok: false, problems: ['e2e evidence is not an object'], warnings };
  if (evidence.simulatedPass !== true) problems.push('simulatedPass is not true');
  if (evidence.realDeviceVerified === true) problems.push('simulated evidence claims realDeviceVerified');
  const tokenPath = hasTokenField(evidence);
  if (tokenPath !== null) problems.push(`token-like field present: ${tokenPath}`);
  if (JSON.stringify(evidence).includes('x-skylight-token')) problems.push('evidence contains the token header value');

  const axes = evidence.existingSummary?.axes ?? {};
  if (evidence.existingSummary?.allSourcesSimulated !== true) problems.push('existing summary is not marked simulated');
  for (const [axis, view] of Object.entries(axes)) {
    if (view?.source !== 'sim:debug') problems.push(`axis ${axis} source is ${String(view?.source)}, not sim:debug`);
  }
  if (evidence.open?.simulated !== true) problems.push('open result is not simulated');
  if (evidence.open?.binding !== 'confirmed') problems.push('simulated device is not confirmed-bound');

  const progressIds = new Set((evidence.progress ?? []).map((row) => row?.operationId).filter(Boolean));
  if (!progressIds.has(D1_OPERATION_ID)) problems.push('progress does not carry the expected operation id');
  if (evidence.run?.cancelled !== true) problems.push('run was not cancelled');
  if (evidence.run?.operationId !== D1_OPERATION_ID) problems.push('run terminal operation id differs');
  if (!(evidence.cursor?.operationIds ?? []).includes(D1_OPERATION_ID)) problems.push('cursor lost the operation id');
  if (evidence.close?.closed !== true || evidence.close?.state !== 'closed') problems.push('close did not reach closed');
  if (!zeroStats(evidence.statsAfterClose)) problems.push('resources remain after close');
  if (evidence.disabledStats?.enabled !== false) problems.push('default-off host reports enabled');
  if (!zeroStats(evidence.disabledStats)) problems.push('default-off host has runtime resources');
  if ((evidence.disabledDevices ?? []).length !== 0) problems.push('default-off host created simulated devices');
  if (evidence.disabledProbe?.code !== 'device/unsupported') problems.push('default-off probe was not rejected with device/unsupported');
  if (evidence.hostExit?.exit !== 0 && evidence.hostExit?.exit !== null) problems.push(`enabled host exit ${String(evidence.hostExit?.exit)}`);
  if (evidence.disabledHostExit?.exit !== 0 && evidence.disabledHostExit?.exit !== null) problems.push(`disabled host exit ${String(evidence.disabledHostExit?.exit)}`);

  // B1：稳定公开面与隔离 dev MCP 的边界。
  if (evidence.publicFace?.unchanged !== true) problems.push('public MCP/action face is not marked unchanged');
  if (evidence.publicFace?.toolCount !== 12 || evidence.publicFace?.actionCount !== 41) problems.push('public tool/action count differs');
  if (!(evidence.publicFace?.toolsJsonBytes <= MCP_BUDGET_BYTES)) problems.push('public TOOLS JSON is over budget');
  if (evidence.mcp?.toolCount !== 1 || !(evidence.mcp?.toolNames ?? []).includes('debug')) problems.push('dev MCP is not exactly one debug tool');
  if (evidence.mcp?.serverName !== 'skylight-debug-dev-mcp') problems.push('dev MCP server name differs');
  if (evidence.devMcpDisabledExit?.exit !== 2) problems.push('dev MCP is not gated off without the isolated env');
  if (evidence.afterClose?.state !== 'closed') problems.push('session did not stay closed after close');
  if (evidence.windowSummaryAfterClose?.operationIdVisible !== true) problems.push('existing summary lost the operation id after close');

  const cross = evidence.crossSurface ?? {};
  if (cross.operationId !== D1_OPERATION_ID) problems.push('cross-surface operation id differs');
  if (cross.hostRpcVisible !== true) problems.push('operation id not visible on Host RPC');
  if (cross.mcpVisible !== true) problems.push('operation id not visible on isolated dev MCP');
  if (evidence.windowRequested === true) {
    if (evidence.window?.status !== 'ok') {
      problems.push(`window not verified: ${String(evidence.window?.reason ?? evidence.window?.status ?? 'missing')}`);
    } else {
      if (evidence.window.showsSimulatedDevice !== true) problems.push('window summary does not show the simulated device');
      if (evidence.window.operationIdVisible !== true) problems.push('window summary does not show the operation id');
      if (evidence.window.showsDebugFeedback !== true) problems.push('window summary does not show debug feedback');
      if (typeof evidence.window.screenshot !== 'string' || evidence.window.screenshot === '') problems.push('window evidence has no screenshot');
      if (cross.windowVisible !== true) problems.push('cross-surface window visibility is not true');
    }
  }
  return { ok: problems.length === 0, problems, warnings };
}

export function validateResource(evidence) {
  const problems = [];
  const warnings = [];
  if (evidence === null || typeof evidence !== 'object') return { ok: false, problems: ['resource evidence is not an object'], warnings };
  for (const state of ['disabled', 'unused', 'used', 'closed60s']) {
    if (evidence[state] === undefined) problems.push(`missing state ${state}`);
  }
  if (evidence.method?.closeWaitMs !== 60_000) problems.push('close wait is not 60s');
  if (evidence.used?.stats?.sessions !== 1) problems.push('used state has no active session');
  if (evidence.used?.stats?.processes !== 0) problems.push('simulated used state spawned a process');
  if (evidence.disabled?.stats?.enabled !== false) problems.push('disabled state is enabled');
  if (!zeroStats(evidence.disabled?.stats)) problems.push('disabled state has runtime resources');
  if (!zeroStats(evidence.closed60s?.stats)) problems.push('closed state has runtime resources');
  const baseline = evidence.unused?.summary?.processes?.median;
  const closed = evidence.closed60s?.summary?.processes?.median;
  if (baseline !== closed) problems.push(`process count did not return to baseline (${String(baseline)} → ${String(closed)})`);
  if (evidence.verdict?.defaultOffZeroRuntime !== true) problems.push('verdict defaultOffZeroRuntime is not true');
  if (evidence.verdict?.closeReleasesRuntime !== true) problems.push('verdict closeReleasesRuntime is not true');
  if (evidence.realToolProcessVerified === true) problems.push('resource evidence claims real tool process verification');
  return { ok: problems.length === 0, problems, warnings };
}

export function validateBudget(evidence) {
  const problems = [];
  const warnings = [];
  if (evidence === null || typeof evidence !== 'object') return { ok: false, problems: ['budget evidence is not an object'], warnings };
  if (evidence.toolCount !== 12) problems.push(`tool count is ${String(evidence.toolCount)}, expected 12`);
  if (!(evidence.baseline?.jsonBytes <= MCP_BUDGET_BYTES)) problems.push(`TOOLS JSON is ${String(evidence.baseline?.jsonBytes)} B, over budget`);
  if (evidence.publicActionCount !== 41) problems.push(`public action count is ${String(evidence.publicActionCount)}, expected 41`);
  if (evidence.conclusion?.publicMcpItemPassed !== false) problems.push('public MCP item claims passed without approval');
  if (evidence.conclusion?.fitsWithUsableDescription === true && evidence.conclusion?.publicMcpItemPassed !== true) {
    warnings.push('budget says a usable description fits; re-check the tool/action mapping');
  }
  return { ok: problems.length === 0, problems, warnings };
}

export function validateAll({ e2e, resource, budget }) {
  const parts = {
    e2e: validateE2E(e2e),
    resource: validateResource(resource),
    budget: validateBudget(budget),
  };
  return {
    ok: parts.e2e.ok && parts.resource.ok && parts.budget.ok,
    parts,
    problems: [
      ...parts.e2e.problems.map((problem) => `e2e: ${problem}`),
      ...parts.resource.problems.map((problem) => `resource: ${problem}`),
      ...parts.budget.problems.map((problem) => `budget: ${problem}`),
    ],
    warnings: [
      ...parts.e2e.warnings.map((warning) => `e2e: ${warning}`),
      ...parts.resource.warnings.map((warning) => `resource: ${warning}`),
      ...parts.budget.warnings.map((warning) => `budget: ${warning}`),
    ],
  };
}
