/**
 * D4 Phase A 证据校验器（供 validate-evidence.mjs 与 negatives.mjs 共用）。
 *
 * 只读证据 JSON，不启动 Host、不碰设备。拒绝的是"把假工具/无板证据写成真机通过"、
 * "关闭后仍有资源"、"operation id 断裂"、"公开面被扩写"、"真工具执行了禁入命令"。
 * 它不检查外部现实，只检查证据自身是否自洽且守住 Phase A 边界。
 */

export const D4_OPERATION_ID = 'op-d4-run-1';
export const D4_DEVICE_ID = 'esp32s3:CC:68:C7:8D:B4:0C';
export const D4_ENDPOINT_LOCATOR = 'usb-jtag://303A:1001/CC:68:C7:8D:B4:0C';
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
  && stats.pending === 0 && (stats.stranded === undefined || stats.stranded === 0);

export function validateD4E2E(evidence) {
  const problems = [];
  const warnings = [];
  if (evidence === null || typeof evidence !== 'object') return { ok: false, problems: ['e2e evidence is not an object'], warnings };
  if (evidence.phase !== 'A') problems.push('phase is not A');
  if (evidence.fakePass !== true) problems.push('fakePass is not true');
  if (evidence.realDeviceVerified === true) problems.push('fake-tool evidence claims realDeviceVerified');
  if (evidence.fakeTool?.kind !== 'fake-openocd') problems.push('fakeTool.kind is not fake-openocd');
  if (evidence.fakeTool?.realOpenOcdExecuted === true) problems.push('evidence claims the real OpenOCD was executed');
  if (evidence.fakeTool?.boardConnected === true) problems.push('evidence claims a board was connected');
  const tokenPath = hasTokenField(evidence);
  if (tokenPath !== null) problems.push(`token-like field present: ${tokenPath}`);
  if (JSON.stringify(evidence).includes('x-skylight-token')) problems.push('evidence contains the token header value');
  if (JSON.stringify(evidence).includes('sim:debug')) problems.push('evidence contains simulated device evidence');

  const open = evidence.open ?? {};
  if (open.deviceId !== D4_DEVICE_ID) problems.push(`open deviceId is ${String(open.deviceId)}`);
  if (open.mac !== 'CC:68:C7:8D:B4:0C') problems.push('open MAC differs');
  if (open.endpointLocator !== D4_ENDPOINT_LOCATOR) problems.push('endpoint locator is not usb-jtag://303A:1001/<mac>');
  if (open.binding !== 'confirmed') problems.push('device is not confirmed-bound');
  if (open.serialRelation?.unified !== false) problems.push('debug/serial endpoints claim unification');
  if (open.dualCoreClaim !== false) problems.push('evidence claims dual-core');
  if (open.cpu1Examination === 'succeeded') problems.push('CPU1 examination claimed without evidence');
  for (const axis of ['interface', 'probe', 'target', 'cpu', 'occupancy']) {
    if (open.axisSources?.[axis] !== 'openocd') problems.push(`axis ${axis} source is ${String(open.axisSources?.[axis])}, not openocd`);
  }
  if (open.cpu0Examined !== true) problems.push('CPU0 was not examined');
  if (open.startup?.waitedForExam !== true) problems.push('open did not wait for CPU0 examination (B1)');
  if (open.startupLogOrder?.examBeforeTargets !== true) problems.push('fake log shows targets before examination (B1)');
  if (open.startupLogOrder?.targetsBeforeExam === true) problems.push('targets were sent before examination (B1)');
  if (open.connectionEvidence?.cpu0Examined !== true) problems.push('connection evidence lacks CPU0 examination');
  if (open.connectionEvidence?.haltedDuringConnect !== true) problems.push('connection halt was not latched (B2)');
  if (open.connectionEvidence?.resetCause?.code !== 21) problems.push('connection reset cause was not latched (B2)');
  if (open.connectionEvidence?.haltedPc !== '0x42015a50') problems.push('connection halted PC was not latched (B2)');
  if (open.startupLogOrder?.connectLogsLatched !== true) problems.push('connection logs were not latched in the log order evidence (B2)');

  const run = evidence.run ?? {};
  if (run.operationId !== D4_OPERATION_ID) problems.push('run operation id differs');
  if (run.halted !== true) problems.push('probe did not halt');
  if (run.resumed !== true) problems.push('probe did not resume');
  for (const register of ['pc', 'ps', 'a1']) {
    if (!/^0x[0-9a-f]+$/.test(String(run.registers?.[register] ?? ''))) problems.push(`register ${register} missing`);
  }
  if (evidence.feedbackDuringRun?.operationIdVisible !== true) problems.push('existing summary did not show the run operation id');
  if (!String(evidence.feedbackDuringRun?.text ?? '').includes('action=debug.run')) problems.push('feedback lost action=debug.run');
  if (!String(evidence.feedbackDuringRun?.text ?? '').includes('source=openocd')) problems.push('feedback lost source=openocd');

  const close = evidence.close ?? {};
  if (close.closed !== true) problems.push('close did not reach closed');
  if (close.summaryState !== 'closed') problems.push('close summary state differs');
  if (!zeroStats(close.statsAfterClose)) problems.push('runtime resources remain after close');
  if (close.pidAliveAfterClose !== false) problems.push('tool pid still alive after close');
  if (close.tcpPortAfterClose === 'open') problems.push('Tcl port still accepts connections after close');
  if (close.occupancy !== 'idle') problems.push('occupancy is not idle after a clean close');
  if (!String(close.feedbackAfterClose ?? '').includes(D4_OPERATION_ID)) problems.push('existing summary lost the operation id after close');

  if (evidence.crossSurface?.operationId !== D4_OPERATION_ID) problems.push('cross-surface operation id differs');
  if (evidence.crossSurface?.hostRpcVisible !== true) problems.push('operation id not visible on Host RPC');
  if (evidence.crossSurface?.mcpVisible !== true) problems.push('operation id not visible on dev MCP');
  if (evidence.windowRequested === true) {
    if (evidence.window?.status !== 'ok') {
      problems.push(`window not verified: ${String(evidence.window?.reason ?? evidence.window?.status ?? 'missing')}`);
    } else {
      if (evidence.window.operationIdVisible !== true) problems.push('window summary does not show the operation id');
      if (evidence.window.showsOpenOcdDevice !== true) problems.push('window summary does not show the OpenOCD device');
      if (evidence.window.showsOpenOcdFeedback !== true) problems.push('window summary does not show OpenOCD feedback');
      if (typeof evidence.window.screenshot !== 'string' || evidence.window.screenshot === '') problems.push('window evidence has no screenshot');
      if (evidence.crossSurface?.windowVisible !== true) problems.push('cross-surface window visibility is not true');
    }
  }

  const face = evidence.publicFace ?? {};
  if (face.unchanged !== true) problems.push('public MCP/action face is not marked unchanged');
  if (face.toolCount !== 12 || face.actionCount !== 41) problems.push('public tool/action count differs');
  if (!(face.toolsJsonBytes <= MCP_BUDGET_BYTES)) problems.push('public TOOLS JSON is over budget');
  if (evidence.mcp?.toolCount !== 1 || !(evidence.mcp?.toolNames ?? []).includes('debug')) problems.push('dev MCP is not exactly one debug tool');
  if (evidence.mcp?.serverName !== 'skylight-debug-openocd-dev-mcp') problems.push('dev MCP server name differs');
  if (evidence.disabled?.stats?.enabled !== false) problems.push('default-off host reports enabled');
  if (!zeroStats(evidence.disabled?.stats)) problems.push('default-off host has runtime resources');
  if (evidence.disabled?.open?.code !== 'device/unsupported') problems.push('default-off open was not rejected');
  if ((evidence.disabled?.devices ?? []).length !== 0) problems.push('default-off host registered a device');
  if (evidence.disabled?.devMcpExit?.exit !== 2) problems.push('dev MCP is not gated off without the isolated env');
  if (evidence.hostExit?.exit !== 0 && evidence.hostExit?.exit !== null) problems.push(`enabled host exit ${String(evidence.hostExit?.exit)}`);
  if (evidence.disabledHostExit?.exit !== 0 && evidence.disabledHostExit?.exit !== null) problems.push(`disabled host exit ${String(evidence.disabledHostExit?.exit)}`);
  return { ok: problems.length === 0, problems, warnings };
}

export function validateD4RealTool(realTool) {
  const problems = [];
  const warnings = [];
  if (realTool === null || typeof realTool !== 'object') return { ok: false, problems: ['real-tool-check is not an object'], warnings };
  if (realTool.available !== true) problems.push('real OpenOCD candidate is not available');
  if (realTool.version?.ok !== true) problems.push('--version did not succeed');
  if (realTool.version?.matchesExpected !== true) problems.push('real tool version does not match the pinned version');
  if (realTool.boardConnected === true) problems.push('real-tool check claims a board was connected');
  const executed = Array.isArray(realTool.executed) ? realTool.executed : [];
  if (executed.length !== 1 || executed[0] !== '--version') problems.push('real-tool check executed something other than --version');
  for (const name of ['init', 'examine', 'reset', 'halt', 'resume', 'shutdown']) {
    if (!(realTool.notExecuted ?? []).includes(name)) problems.push(`real-tool notExecuted lost ${name}`);
  }
  if (!Array.isArray(realTool.scripts) || realTool.scripts.length !== 5
    || realTool.scripts.some((script) => script.exists !== true || typeof script.sha256 !== 'string')) {
    problems.push('pinned scripts are missing or hashed');
  }
  if (typeof realTool.sha256 !== 'string' || realTool.sha256.length !== 64) problems.push('tool SHA256 missing');
  return { ok: problems.length === 0, problems, warnings };
}

export function validateD4Exchange(exchange) {
  const problems = [];
  const warnings = [];
  if (exchange === null || typeof exchange !== 'object') return { ok: false, problems: ['MCP exchange is not an object'], warnings };
  const text = JSON.stringify(exchange);
  if (!text.includes(D4_OPERATION_ID)) problems.push('MCP exchange lost the operation id');
  if (hasTokenField(exchange) !== null) problems.push('MCP exchange contains a token-like field');
  if (text.includes('x-skylight-token')) problems.push('MCP exchange contains the token header value');
  if (!Array.isArray(exchange.devMcp) || exchange.devMcp.length === 0) problems.push('MCP exchange has no dev MCP entries');
  if (!Array.isArray(exchange.hostRpc) || exchange.hostRpc.length === 0) problems.push('MCP exchange has no Host RPC entries');
  const devText = JSON.stringify(exchange.devMcp ?? []);
  if (!devText.includes('debug.openocd')) problems.push('dev MCP exchange does not target debug.openocd');
  return { ok: problems.length === 0, problems, warnings };
}

export function validateD4All({ e2e, realTool, exchange }) {
  const parts = {
    e2e: validateD4E2E(e2e),
    realTool: validateD4RealTool(realTool),
    exchange: validateD4Exchange(exchange),
  };
  return {
    ok: parts.e2e.ok && parts.realTool.ok && parts.exchange.ok,
    parts,
    problems: [
      ...parts.e2e.problems.map((problem) => `e2e: ${problem}`),
      ...parts.realTool.problems.map((problem) => `real-tool: ${problem}`),
      ...parts.exchange.problems.map((problem) => `exchange: ${problem}`),
    ],
    warnings: [
      ...parts.e2e.warnings.map((warning) => `e2e: ${warning}`),
      ...parts.realTool.warnings.map((warning) => `real-tool: ${warning}`),
      ...parts.exchange.warnings.map((warning) => `exchange: ${warning}`),
    ],
  };
}
