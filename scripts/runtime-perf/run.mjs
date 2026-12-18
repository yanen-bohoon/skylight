#!/usr/bin/env node
// 稳定入口：明窗 A/B 性能复测套件。
//
//   node scripts/runtime-perf/run.mjs --profile smoke     # 冒烟（不能当正式数据）
//   node scripts/runtime-perf/run.mjs --profile formal    # 正式 3 对 AB/BA/AB
//
// 版本、场景、输入、采样与统计口径全部来自 runtime-perf.config.json。干净检出可用
// --node-modules 指向已有只读依赖（不安装、不运行 postinstall）。
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync, existsSync, symlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, cpus, totalmem, release } from 'node:os';
import { createHash } from 'node:crypto';
import { loadConfig, resolveProfile, parseArgs, toolFingerprint } from './common.mjs';

const SCRIPT_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PROJECT_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { options, flags } = parseArgs();
const CONFIG_PATH = resolve(options.config ?? join(SCRIPT_ROOT, 'runtime-perf.config.json'));
const { config } = loadConfig(CONFIG_PATH);
const PROFILE_NAME = options.profile ?? 'formal';
const profile = resolveProfile(config, PROFILE_NAME);
const PAIRS = Number(options.pairs ?? profile.pairs ?? 3);
if (!Number.isInteger(PAIRS) || PAIRS < 1 || PAIRS > 3) throw Error('--pairs 只能是 1..3');
const ATTEMPTS = Number(options.attempts ?? 3);
const OUT = resolve(options.out ?? (PROFILE_NAME === 'smoke' ? config.paths.smokeEvidence : config.paths.evidence));
const SKIP_SUITE = flags.has('skip-suite');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

const nodeModules = resolve(options['node-modules'] ?? join(PROJECT_ROOT, 'node_modules'));
if (!existsSync(nodeModules)) {
  console.error(`找不到 node_modules: ${nodeModules}`);
  console.error('干净检出请用 --node-modules 指向一份已有只读依赖；本套件不运行 npm install/postinstall。');
  process.exit(2);
}
if (!existsSync(join(PROJECT_ROOT, 'node_modules'))) {
  try { symlinkSync(nodeModules, join(PROJECT_ROOT, 'node_modules'), 'junction'); } catch (error) {
    console.error(`无法为干净检出建立 node_modules junction: ${error.message}`);
    process.exit(2);
  }
}
function electronPackagePath() { return join(nodeModules, 'electron/package.json'); }
function electronVersion() { return JSON.parse(readFileSync(electronPackagePath(), 'utf8')).version; }
function electronNodeVersion() {
  try {
    const binary = join(nodeModules, 'electron/dist/electron.exe');
    const output = execFileSync(binary, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).trim();
    return output.split(/\r?\n/).at(-1);
  } catch { return null; }
}
function noise() {
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$cpu=(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime; $p=@(Get-Process -Name node,electron,orca,Skylight -ErrorAction SilentlyContinue | Group-Object ProcessName | Select-Object Name,Count); @{totalCpuPercent=$cpu;processCounts=$p;capturedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 4 -Compress`], { encoding: 'utf8', windowsHide: true }).trim();
    return JSON.parse(output);
  } catch (error) { return { error: error.message }; }
}
function prepareSnapshot(commit, label) {
  const target = join(mkdtempSync(join(tmpdir(), 'skylight-runtime-perf-snapshot-')), label);
  const result = spawnSync(process.execPath, [
    join(SCRIPT_ROOT, 'prepare.mjs'),
    '--commit', commit,
    '--label', label,
    '--out', target,
    '--node-modules', nodeModules,
  ], { encoding: 'utf8', timeout: 10 * 60 * 1000, windowsHide: true, cwd: PROJECT_ROOT });
  if (result.status !== 0) throw Error(`prepare ${label} 失败: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)).snapshot;
}

const versionA = options['version-a'] ?? config.versions.A;
const versionB = options['version-b'] ?? config.versions.B;
const SNAPSHOT_A = options['snapshot-a'] !== undefined ? resolve(options['snapshot-a']) : prepareSnapshot(versionA, 'A');
const SNAPSHOT_B = options['snapshot-b'] !== undefined ? resolve(options['snapshot-b']) : prepareSnapshot(versionB, 'B');
const markerA = JSON.parse(readFileSync(join(SNAPSHOT_A, '.baseline-source.json'), 'utf8'));
const markerB = JSON.parse(readFileSync(join(SNAPSHOT_B, '.baseline-source.json'), 'utf8'));
if (markerA.label !== 'A' || markerB.label !== 'B') throw Error('snapshot labels must be A/B');
if (markerA.commit === markerB.commit) throw Error('A/B commits identical');
const changed = markerA.attributionFiles.filter((row, index) => row.sha256 !== markerB.attributionFiles[index].sha256).map(row => row.path);
if (changed.length === 0) throw Error('A/B source hashes identical');

mkdirSync(join(OUT, 'rounds'), { recursive: true });
mkdirSync(join(OUT, 'attempts'), { recursive: true });
mkdirSync(join(OUT, 'logs'), { recursive: true });
mkdirSync(join(OUT, 'snapshots'), { recursive: true });
for (const [label, snapshot] of [['A', SNAPSHOT_A], ['B', SNAPSHOT_B]]) {
  copyFileSync(join(snapshot, '.baseline-source.json'), join(OUT, 'snapshots', `${label}.baseline-source.json`));
  copyFileSync(join(snapshot, 'version-marker.json'), join(OUT, 'snapshots', `${label}.version-marker.json`));
}

const fingerprint = toolFingerprint(CONFIG_PATH, SCRIPT_ROOT, { electron: electronVersion(), node: process.version });
const include = config.fingerprint?.include ?? [];
const scriptHashes = Object.fromEntries(include.filter(name => name !== 'runtime-perf.config.json' && existsSync(join(SCRIPT_ROOT, name))).map(name => [name, sha256(readFileSync(join(SCRIPT_ROOT, name)))]));
const profiles = Object.fromEntries(Object.keys(config.profiles).map(name => {
  const resolved = resolveProfile(config, name);
  return [name, {
    name,
    inputPerRound: resolved.totalLines,
    scenarioCounts: resolved.counts,
    scenarioDelays: resolved.scenarios.map(scenario => scenario.delayMs),
    extraRecords: resolved.extraRecords,
    flashProgressLines: config.flash?.progressSteps ?? 11,
    rawBytes: resolved.rawBytes,
    minRoundsPerLabel: resolved.minRoundsPerLabel,
    pairs: resolved.pairs,
    notFormalData: resolved.notFormalData === true,
  }];
}));
const environment = {
  schema: 'skylight-runtime-perf-environment/1',
  capturedAt: new Date().toISOString(),
  profile: PROFILE_NAME,
  configPath: CONFIG_PATH,
  configFingerprint: fingerprint,
  os: { release: release(), cpus: cpus()[0]?.model ?? null, logicalCpus: cpus().length, memoryBytes: totalmem() },
  node: process.version,
  electron: electronVersion(),
  electronNode: electronNodeVersion(),
  nodeModules,
  hostEngine: config.hostEngine,
  agentTransport: config.agentTransport,
  project: config.project,
  gitHead: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: PROJECT_ROOT, encoding: 'utf8' }).trim(); } catch { return null; } })(),
  scriptHashes,
  snapshots: {
    A: { path: SNAPSHOT_A, commit: markerA.commit, tree: markerA.tree, archiveSha256: markerA.archiveSha256 },
    B: { path: SNAPSHOT_B, commit: markerB.commit, tree: markerB.tree, archiveSha256: markerB.archiveSha256 },
  },
  noiseBefore: noise(),
};
const group = marker => ({
  label: marker.label,
  commit: marker.commit,
  tree: marker.tree,
  archiveSha256: marker.archiveSha256,
  fileCount: marker.fileCount,
  attributionHashes: Object.fromEntries(marker.attributionFiles.map(row => [row.path, row.sha256])),
});
const manifest = {
  schema: 'skylight-runtime-retest-manifest/1',
  createdAt: new Date().toISOString(),
  profile: PROFILE_NAME,
  config: { path: CONFIG_PATH, fingerprint },
  groups: { A: group(markerA), B: group(markerB) },
  changedAttributionFiles: changed,
  scriptHashes,
  environment: { electron: environment.electron, electronNode: environment.electronNode, node: environment.node },
  profiles,
  notFormalData: PROFILE_NAME === 'smoke',
};
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
writeFileSync(join(OUT, 'environment.json'), JSON.stringify(environment, null, 2));

const order = [];
let roundNumber = 0;
for (let pair = 1; pair <= PAIRS; pair += 1) {
  const labels = pair % 2 === 1 ? ['A', 'B'] : ['B', 'A'];
  for (let position = 1; position <= 2; position += 1) {
    roundNumber += 1;
    order.push({ pair, position, label: labels[position - 1], round: roundNumber });
  }
}
const runOrder = {
  schema: 'skylight-runtime-retest-run-order/1',
  generatedAt: new Date().toISOString(),
  profile: PROFILE_NAME,
  configFingerprint: fingerprint,
  plannedOrder: order,
  attempts: [],
  validRounds: [],
  invalidRounds: [],
  suiteSteps: [],
  notes: [
    `profile=${PROFILE_NAME}；每轮 ${profile.totalLines} 行 + ${profile.extraRecords} 条模拟/工作流记录。`,
    '同机串行交替 A/B；每轮独立临时 home，运行前后核对快照哈希。',
    '失败轮保留在 attempts/，不静默剔除。',
    ...(PROFILE_NAME === 'smoke' ? ['冒烟数据只验证链路/归属/校验器，不能当正式性能数据。'] : []),
  ],
};
function writeOrder() { writeFileSync(join(OUT, 'run-order.json'), JSON.stringify(runOrder, null, 2)); }
writeOrder();

for (const entry of order) {
  const snapshot = entry.label === 'A' ? SNAPSHOT_A : SNAPSHOT_B;
  const firstDir = join(OUT, 'rounds', `round-${String(entry.round).padStart(2, '0')}-${entry.label}`);
  let success = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const dir = attempt === 1 ? firstDir : join(OUT, 'attempts', `round-${String(entry.round).padStart(2, '0')}-${entry.label}-attempt-${attempt}`);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const logFile = join(OUT, 'logs', `round-${String(entry.round).padStart(2, '0')}-${entry.label}-attempt-${attempt}.log`);
    const startedAt = new Date().toISOString();
    const commandArgs = [
      join(SCRIPT_ROOT, 'run-round.mjs'),
      '--snapshot', snapshot,
      '--label', entry.label,
      '--round', String(entry.round),
      '--pair', String(entry.pair),
      '--position', String(entry.position),
      '--attempt', String(attempt),
      '--out', dir,
      '--manifest', join(OUT, 'manifest.json'),
      '--config', CONFIG_PATH,
      '--profile', PROFILE_NAME,
      '--agent', config.agentTransport,
      '--host-engine', config.hostEngine,
    ];
    const result = spawnSync(process.execPath, commandArgs, { cwd: PROJECT_ROOT, env: process.env, encoding: 'utf8', timeout: 20 * 60 * 1000, windowsHide: true });
    const finishedAt = new Date().toISOString();
    let roundJson = null;
    try { roundJson = JSON.parse(readFileSync(join(dir, 'round.json'), 'utf8')); } catch {}
    const valid = result.status === 0 && roundJson?.meta?.valid === true;
    const record = {
      round: entry.round, pair: entry.pair, position: entry.position, label: entry.label, attempt,
      dir: dir.slice(OUT.length + 1).replaceAll('\\', '/'),
      startedAt, finishedAt,
      exitCode: result.status, signal: result.signal ?? null, valid,
      errors: roundJson?.errors ?? (result.error ? [String(result.error)] : []),
      integrityFailures: roundJson?.integrityFailures ?? [],
      stdoutTail: String(result.stdout ?? '').slice(-8000),
      stderrTail: String(result.stderr ?? '').slice(-8000),
    };
    writeFileSync(logFile, `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    runOrder.attempts.push(record);
    if (valid) {
      success = record;
      runOrder.validRounds.push({ round: entry.round, pair: entry.pair, position: entry.position, label: entry.label, dir: record.dir, startedAt, finishedAt });
      writeOrder();
      console.log(`round ${entry.round} ${entry.label} attempt ${attempt}: valid (${roundJson.hostReadyMs?.toFixed?.(1)}ms host ready)`);
      break;
    }
    console.log(`round ${entry.round} ${entry.label} attempt ${attempt}: INVALID exit=${result.status} errors=${JSON.stringify(record.errors).slice(0, 500)}`);
    writeOrder();
  }
  if (success === null) {
    runOrder.invalidRounds.push({ round: entry.round, label: entry.label, pair: entry.pair, position: entry.position, reason: `all ${ATTEMPTS} attempts failed` });
    writeOrder();
  }
}
environment.noiseAfter = noise();
environment.finishedAt = new Date().toISOString();
writeFileSync(join(OUT, 'environment.json'), JSON.stringify(environment, null, 2));

if (!SKIP_SUITE) {
  const steps = [
    ['validate', ['validate.mjs', '--evidence', OUT, '--manifest', join(OUT, 'manifest.json'), '--profile', PROFILE_NAME]],
    ['summarize', ['summarize.mjs', '--evidence', OUT, '--config', CONFIG_PATH, '--profile', PROFILE_NAME]],
    ['negatives', ['negatives.mjs', '--evidence', OUT, '--manifest', join(OUT, 'manifest.json'), '--profile', PROFILE_NAME]],
    ['recompute', ['recompute.mjs', '--evidence', OUT, '--pair', '1', '--config', CONFIG_PATH, '--profile', PROFILE_NAME]],
    ['report', ['report.mjs', '--evidence', OUT, '--manifest', join(OUT, 'manifest.json')]],
    ['manifest', ['manifest.mjs', '--evidence', OUT, '--include', join(OUT, 'report.md')]],
  ];
  for (const [name, stepArgs] of steps) {
    const script = join(SCRIPT_ROOT, stepArgs[0]);
    if (!existsSync(script)) {
      runOrder.suiteSteps.push({ name, skipped: true, reason: 'script missing' });
      writeOrder();
      continue;
    }
    const result = spawnSync(process.execPath, [script, ...stepArgs.slice(1)], { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 10 * 60 * 1000 });
    runOrder.suiteSteps.push({ name, exitCode: result.status, signal: result.signal ?? null, stdoutTail: String(result.stdout ?? '').slice(-10000), stderrTail: String(result.stderr ?? '').slice(-10000) });
    writeOrder();
    if (result.status !== 0) break;
  }
}
runOrder.finishedAt = new Date().toISOString();
writeOrder();
console.log(JSON.stringify({ profile: PROFILE_NAME, valid: runOrder.validRounds.length, invalid: runOrder.invalidRounds, suite: runOrder.suiteSteps.map(step => ({ name: step.name, exitCode: step.exitCode, skipped: step.skipped })), out: OUT }));
process.exit(runOrder.invalidRounds.length === 0 ? 0 : 1);
