#!/usr/bin/env node
/**
 * D4 负例：对已入库证据做受控篡改，确认校验器逐条拒绝。原件必须先通过。
 *
 * 只读证据 JSON；负例在内存里克隆，不改工作区文件。任一负例漏过 → 退出码 1。
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateD4All } from './evidence-checks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d4');
const readJson = async (name) => JSON.parse(await readFile(join(OUT, name), 'utf8'));

const original = {
  e2e: await readJson('d4-e2e.json'),
  realTool: await readJson('real-tool-check.json'),
  exchange: await readJson('d4-mcp-exchange.json'),
};

const clone = (value) => structuredClone(value);

const MUTATIONS = [
  ['real-device-claim', (e) => { e.realDeviceVerified = true; }],
  ['fake-tool-claims-real-openocd', (e) => { e.fakeTool.realOpenOcdExecuted = true; }],
  ['fake-tool-claims-board', (e) => { e.fakeTool.boardConnected = true; }],
  ['axis-source-simulated', (e) => { e.open.axisSources.target = 'sim:debug'; }],
  ['device-identity-mismatch', (e) => { e.open.deviceId = 'esp32s3:00:00:00:00:00:00'; }],
  ['endpoint-sim-locator', (e) => { e.open.endpointLocator = 'sim://probe/board'; }],
  ['dual-core-claim', (e) => { e.open.dualCoreClaim = true; }],
  ['cpu1-claimed', (e) => { e.open.cpu1Examination = 'succeeded'; }],
  ['probe-no-resume', (e) => { e.run.resumed = false; }],
  ['close-resource-leak', (e) => { e.close.statsAfterClose.processes = 1; }],
  ['close-stranded-leftover', (e) => { e.close.statsAfterClose.stranded = 1; }],
  ['close-pid-alive', (e) => { e.close.pidAliveAfterClose = true; }],
  ['close-port-listening', (e) => { e.close.tcpPortAfterClose = 'open'; }],
  ['close-occupancy-busy', (e) => { e.close.occupancy = 'busy'; }],
  ['close-not-closed', (e) => { e.close.closed = false; }],
  ['operation-id-break', (e) => { e.crossSurface.operationId = 'op-other'; }],
  ['feedback-lost-id', (e) => { e.feedbackDuringRun.operationIdVisible = false; }],
  ['close-feedback-lost-id', (e) => { e.close.feedbackAfterClose = 'nothing'; }],
  ['window-failed', (e) => {
    e.windowRequested = true;
    e.window = { status: 'failed', reason: 'mutated' };
  }],
  ['window-no-operation-id', (e) => {
    e.windowRequested = true;
    e.window = { status: 'ok', showsOpenOcdDevice: true, showsOpenOcdFeedback: true, screenshot: 'x.png', operationIdVisible: false };
  }],
  ['window-no-device', (e) => {
    e.windowRequested = true;
    e.window = { status: 'ok', showsOpenOcdDevice: false, showsOpenOcdFeedback: true, screenshot: 'x.png', operationIdVisible: true };
  }],
  ['thirteen-product-tools', (e) => { e.publicFace.toolCount = 13; }],
  ['action-42', (e) => { e.publicFace.actionCount = 42; }],
  ['dev-mcp-two-tools', (e) => { e.mcp.toolCount = 2; }],
  ['dev-mcp-name', (e) => { e.mcp.serverName = 'product-mcp'; }],
  ['disabled-still-enabled', (e) => { e.disabled.stats.enabled = true; }],
  ['disabled-resource', (e) => { e.disabled.stats.processes = 1; }],
  ['dev-mcp-ungated', (e) => { e.disabled.devMcpExit.exit = 0; }],
  ['token-leak', (e) => { e.host.token = 'secret'; }],
  ['serial-endpoints-unified', (e) => { e.open.serialRelation.unified = true; }],
  ['simulated-evidence-mixed-in', (e) => { e.note = 'sim:debug'; }],
  ['cpu0-not-examined', (e) => { e.open.cpu0Examined = false; }],
  ['startup-does-not-wait-exam', (e) => { e.open.startup.waitedForExam = false; }],
  ['targets-before-examination', (e) => {
    e.open.startupLogOrder.examBeforeTargets = false;
    e.open.startupLogOrder.targetsBeforeExam = true;
  }],
  ['connection-halt-lost', (e) => { e.open.connectionEvidence.haltedDuringConnect = false; }],
  ['connection-reset-cause-lost', (e) => { e.open.connectionEvidence.resetCause = null; }],
  ['real-tool-init-executed', (_e, real) => { real.executed = ['--version', 'init']; }],
  ['real-tool-version-mismatch', (_e, real) => { real.version.matchesExpected = false; }],
  ['real-tool-board-connected', (_e, real) => { real.boardConnected = true; }],
  ['real-tool-script-unhashed', (_e, real) => { real.scripts[0].sha256 = null; }],
  ['exchange-drops-operation', (_e, _real, exchange) => { exchange.devMcp = []; }],
  ['exchange-token-leak', (_e, _real, exchange) => { exchange.devMcp[0].request.headers = { 'x-skylight-token': 'secret' }; }],
];

const results = [];
let originalResult;
try {
  originalResult = validateD4All(original);
} catch (error) {
  originalResult = { ok: false, problems: [String(error)], warnings: [] };
}
for (const [name, apply] of MUTATIONS) {
  const e2e = clone(original.e2e);
  const realTool = clone(original.realTool);
  const exchange = clone(original.exchange);
  apply(e2e, realTool, exchange);
  const result = validateD4All({ e2e, realTool, exchange });
  results.push({
    name,
    rejected: result.ok === false,
    problem: result.problems[0] ?? null,
    problems: result.problems,
  });
}
const missed = results.filter((row) => row.rejected !== true);
const report = {
  schema: 'skylight-debug-d4-negatives/1',
  generatedAt: new Date().toISOString(),
  originalGreen: originalResult.ok === true,
  originalProblems: originalResult.problems ?? [],
  total: results.length,
  rejected: results.length - missed.length,
  missed: missed.map((row) => row.name),
  results,
};
await writeFile(join(OUT, 'negatives.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
  originalGreen: report.originalGreen,
  total: report.total,
  rejected: report.rejected,
  missed: report.missed,
}));
process.exitCode = report.originalGreen && missed.length === 0 ? 0 : 1;
