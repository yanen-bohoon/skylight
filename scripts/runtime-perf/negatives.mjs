#!/usr/bin/env node
// 负例自检：在已完成轮次的脱敏副本上制造空数据/删一行/重复一行/去 DOM/换来源，
// 要求原校验器拒绝通过；再对原件复跑，要求通过。只验证校验器，不替代真实运行。
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const evidence = resolve(option('evidence'));
const manifestPath = resolve(option('manifest'));
const profileName = option('profile', 'formal');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const order = JSON.parse(readFileSync(join(evidence, 'run-order.json'), 'utf8'));
const valid = order.validRounds ?? [];
const firstA = valid.find(entry => entry.label === 'A');
const firstB = valid.find(entry => entry.label === 'B');
if (firstA === undefined || firstB === undefined) {
  console.error('需要至少一个有效 A 轮和一个有效 B 轮');
  process.exit(2);
}
const load = entry => JSON.parse(readFileSync(join(evidence, entry.dir, 'round.json'), 'utf8'));
const roundA = load(firstA);
const roundB = load(firstB);
const clone = value => JSON.parse(JSON.stringify(value));
const groupA = manifest.groups.A;
const groupB = manifest.groups.B;
const outDir = join(evidence, 'negatives');
const caseDir = join(outDir, 'cases');
mkdirSync(caseDir, { recursive: true });

function provenanceOf(round) {
  return {
    meta: {
      label: round.meta.label,
      commit: round.meta.commit,
      tree: round.meta.tree,
      archiveSha256: round.meta.archiveSha256,
      snapshotLabel: round.meta.snapshotLabel,
      expected: clone(round.meta.expected),
    },
    versionAttribution: clone(round.versionAttribution),
  };
}

const cases = [];
function addCase(name, description, round, expectLabel, expectRound, expectedFailureCodeHint) {
  const file = join(caseDir, `${name}.json`);
  writeFileSync(file, JSON.stringify(round, null, 2));
  cases.push({ name, description, file, expectLabel, expectRound, expectedFailureCodeHint });
}

const empty = {};
addCase('empty-object', '空数据：{}，校验器必须拒绝', empty, firstA.label, firstA.round, 'schema');

const emptyScenarios = clone(roundA);
emptyScenarios.scenarios = [];
emptyScenarios.samples = [];
addCase('empty-scenarios', '空数据：场景与采样为空', emptyScenarios, firstA.label, firstA.round, 'scenario-count');

const deleted = clone(roundA);
deleted.scenarios[0].receivedIds.splice(10, 1);
deleted.scenarios[0].receivedAt.splice(10, 1);
deleted.scenarios[0].receivedTexts.splice(10, 1);
addCase('delete-one-line', '删除一条 WS 接收行（原始数组），预计算字段保持不变', deleted, firstA.label, firstA.round, 'ws-raw-sequence');

const duplicated = clone(roundB);
const duplicateSource = duplicated.scenarios[1].mcpIds[10];
duplicated.scenarios[1].mcpIds.splice(10, 0, duplicateSource);
addCase('duplicate-one-line', '重复一条 MCP 接收行（原始数组），预计算字段保持不变', duplicated, firstB.label, firstB.round, 'mcp-raw-sequence');

const noDom = clone(roundA);
noDom.scenarios[0].domEvents = [];
noDom.scenarios[0].domLatency = { n: 0, p50: null, p95: null, min: null, max: null, values: [] };
noDom.scenarios[0].domObservationIncludesLast = false;
noDom.scenarios[0].domObservations = [];
noDom.scenarios[0].domLastEvidence = null;
addCase('strip-dom', '去除 DOM 样本（事件与分位都清空）', noDom, firstA.label, firstA.round, 'dom-empty');

const swapped = clone(roundB);
const provenanceA = provenanceOf(roundA);
swapped.meta.commit = provenanceA.meta.commit;
swapped.meta.tree = provenanceA.meta.tree;
swapped.meta.archiveSha256 = provenanceA.meta.archiveSha256;
swapped.meta.snapshotLabel = 'A';
swapped.meta.expected = provenanceA.meta.expected;
swapped.versionAttribution = provenanceA.versionAttribution;
swapped.versionAttribution.differingFiles = (roundA.versionAttribution.differingFiles ?? []).map(row => ({ ...row }));
if (swapped.versionAttribution.frontendResource !== undefined) {
  swapped.versionAttribution.frontendResource.sha256 = groupA.attributionHashes['client.js'];
  swapped.versionAttribution.frontendResource.expectedSha256 = groupA.attributionHashes['client.js'];
}
if (swapped.versionAttribution.frontendResourceWarm !== undefined) {
  swapped.versionAttribution.frontendResourceWarm.sha256 = groupA.attributionHashes['client.js'];
  swapped.versionAttribution.frontendResourceWarm.expectedSha256 = groupA.attributionHashes['client.js'];
}
addCase('swap-source-b-to-a', '把 B 轮的来源字段整体替换成 A，但保留 B 的测量数据；外部身份仍要求 B', swapped, firstB.label, firstB.round, 'commit-mismatch');

function runValidator(file, expectLabel, expectRound) {
  const result = spawnSync(process.execPath, [
    join(import.meta.dirname ?? resolve('.'), 'validate.mjs'),
    '--round', file,
    '--manifest', manifestPath,
    '--profile', profileName,
    '--expect-label', String(expectLabel),
    '--expect-round', String(expectRound),
    '--no-artifacts',
  ], { encoding: 'utf8', timeout: 120000 });
  let parsed = null;
  try { parsed = JSON.parse(result.stdout); } catch {}
  return {
    exitCode: result.status,
    signal: result.signal ?? null,
    ok: parsed?.ok ?? null,
    failureCodes: (parsed?.failures ?? []).map(failure => failure.code),
    failures: (parsed?.failures ?? []).slice(0, 8),
    stdoutTail: String(result.stdout ?? '').slice(-2000),
    stderrTail: String(result.stderr ?? '').slice(-2000),
  };
}

const results = {
  schema: 'skylight-runtime-retest-negatives/1',
  generatedAt: new Date().toISOString(),
  evidence,
  sourceRounds: { A: firstA.round, B: firstB.round },
  cases: [],
  originals: [],
};
for (const item of cases) {
  const result = runValidator(item.file, item.expectLabel, item.expectRound);
  const rejected = result.exitCode !== 0 && result.ok === false;
  results.cases.push({
    name: item.name,
    description: item.description,
    expectedFailureCodeHint: item.expectedFailureCodeHint,
    rejected,
    ...result,
    hintObserved: result.failureCodes.includes(item.expectedFailureCodeHint),
  });
}
for (const [entry, round] of [[firstA, roundA], [firstB, roundB]]) {
  const file = join(evidence, entry.dir, 'round.json');
  const result = runValidator(file, entry.label, entry.round);
  results.originals.push({ round: entry.round, label: entry.label, ...result, accepted: result.exitCode === 0 && result.ok === true });
}
results.ok = results.cases.every(item => item.rejected)
  && results.originals.every(item => item.accepted)
  && results.cases.every(item => item.hintObserved);
writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify({
  ok: results.ok,
  cases: results.cases.map(item => ({ name: item.name, rejected: item.rejected, exitCode: item.exitCode, codes: item.failureCodes.slice(0, 6), hintObserved: item.hintObserved })),
  originals: results.originals.map(item => ({ round: item.round, label: item.label, accepted: item.accepted, exitCode: item.exitCode })),
}, null, 2));
process.exit(results.ok ? 0 : 1);
