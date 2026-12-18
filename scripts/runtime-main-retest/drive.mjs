#!/usr/bin/env node
// 正式复测驱动器：同机串行交替 AB / BA / AB，各 3 轮；保留全部失败与重跑。
// 只负责编排、清单与运行顺序；测量细节在 run-round.mjs，校验/汇总/负例/复算由
// validate/summarize/negatives/recompute 离线完成。
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus, totalmem, release } from 'node:os';
import { createHash } from 'node:crypto';

const SCRIPT_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const CONTROLLER_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const SNAPSHOT_A = resolve(option('snapshot-a'));
const SNAPSHOT_B = resolve(option('snapshot-b'));
const OUT = resolve(option('out'));
const ATTEMPTS = Number(option('attempts', '3'));
const SKIP_SUITE = args.includes('--skip-suite');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
mkdirSync(join(OUT, 'rounds'), { recursive: true });
mkdirSync(join(OUT, 'attempts'), { recursive: true });
mkdirSync(join(OUT, 'logs'), { recursive: true });
mkdirSync(join(OUT, 'snapshots'), { recursive: true });

const markerA = JSON.parse(readFileSync(join(SNAPSHOT_A, '.baseline-source.json'), 'utf8'));
const markerB = JSON.parse(readFileSync(join(SNAPSHOT_B, '.baseline-source.json'), 'utf8'));
if (markerA.label !== 'A' || markerB.label !== 'B') throw Error('snapshot labels must be A/B');
if (markerA.commit === markerB.commit) throw Error('A/B commits identical');
const changed = markerA.attributionFiles.filter((row, index) => row.sha256 !== markerB.attributionFiles[index].sha256).map(row => row.path);
if (changed.length === 0) throw Error('A/B source hashes identical; cannot distinguish versions');

function electronVersion() {
  return JSON.parse(readFileSync(join(CONTROLLER_ROOT, 'node_modules/electron/package.json'), 'utf8')).version;
}
function electronNodeVersion() {
  try {
    const output = execFileSync(join(CONTROLLER_ROOT, 'node_modules/electron/dist/electron.exe'), ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).trim();
    return output.split(/\r?\n/).at(-1);
  } catch { return null; }
}
function noise() {
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$cpu=(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime; $p=@(Get-Process -Name node,electron,orca,Skylight -ErrorAction SilentlyContinue | Group-Object ProcessName | Select-Object Name,Count); @{totalCpuPercent=$cpu;processCounts=$p;capturedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 4 -Compress`], { encoding: 'utf8', windowsHide: true }).trim();
    return JSON.parse(output);
  } catch (error) {
    return { error: error.message };
  }
}

const scriptNames = ['prepare.mjs', 'fixture.mjs', 'shell-launch.mjs', 'run-round.mjs', 'validate.mjs', 'summarize.mjs', 'negatives.mjs', 'recompute.mjs', 'manifest.mjs', 'drive.mjs'];
const scriptHashes = Object.fromEntries(scriptNames.filter(name => existsSync(join(SCRIPT_ROOT, name))).map(name => [name, sha256(readFileSync(join(SCRIPT_ROOT, name)))]));
const environment = {
  schema: 'skylight-runtime-retest-environment/1',
  capturedAt: new Date().toISOString(),
  os: { release: release(), cpus: cpus()[0]?.model ?? null, logicalCpus: cpus().length, memoryBytes: totalmem() },
  node: process.version,
  electron: electronVersion(),
  electronNode: electronNodeVersion(),
  hostEngine: 'electron',
  agentTransport: 'http',
  project: 'baseline-main',
  gitHead: (() => { try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: CONTROLLER_ROOT, encoding: 'utf8' }).trim(); } catch { return null; } })(),
  scriptHashes,
  snapshots: { A: { path: SNAPSHOT_A, commit: markerA.commit, tree: markerA.tree, archiveSha256: markerA.archiveSha256 }, B: { path: SNAPSHOT_B, commit: markerB.commit, tree: markerB.tree, archiveSha256: markerB.archiveSha256 } },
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
  groups: { A: group(markerA), B: group(markerB) },
  changedAttributionFiles: changed,
  scriptHashes,
  environment: { electron: environment.electron, electronNode: environment.electronNode, node: environment.node },
  profiles: {
    formal: { name: 'formal', inputPerRound: 8300, scenarioCounts: [1000, 1000, 3000, 3000, 200, 100], scenarioDelays: [2, 0, 0, 0, 2, 2], extraRecords: 13, flashProgressLines: 11, rawBytes: 664000, minRoundsPerLabel: 3 },
  },
};
writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
writeFileSync(join(OUT, 'environment.json'), JSON.stringify(environment, null, 2));
for (const [label, snapshot] of [['A', SNAPSHOT_A], ['B', SNAPSHOT_B]]) {
  copyFileSync(join(snapshot, '.baseline-source.json'), join(OUT, 'snapshots', `${label}.baseline-source.json`));
  copyFileSync(join(snapshot, 'version-marker.json'), join(OUT, 'snapshots', `${label}.version-marker.json`));
}

const order = [
  { pair: 1, position: 1, label: 'A', round: 1 },
  { pair: 1, position: 2, label: 'B', round: 2 },
  { pair: 2, position: 1, label: 'B', round: 3 },
  { pair: 2, position: 2, label: 'A', round: 4 },
  { pair: 3, position: 1, label: 'A', round: 5 },
  { pair: 3, position: 2, label: 'B', round: 6 },
];
const runOrder = {
  schema: 'skylight-runtime-retest-run-order/1',
  generatedAt: new Date().toISOString(),
  plannedOrder: order,
  attempts: [],
  validRounds: [],
  invalidRounds: [],
  suiteSteps: [],
  notes: [
    'A = ce1a8b4 审计快照；B = f1630e0 阶段 0-4 收口。',
    '同机串行 A/B/B/A/A/B；每轮独立临时 home，运行前后核对快照哈希。',
    '失败轮保留在 attempts/，不以静默剔除处理。',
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
      '--agent', 'http',
      '--host-engine', 'electron',
    ];
    const result = spawnSync(process.execPath, commandArgs, {
      cwd: CONTROLLER_ROOT,
      env: process.env,
      encoding: 'utf8',
      timeout: 15 * 60 * 1000,
      windowsHide: true,
    });
    const finishedAt = new Date().toISOString();
    let roundJson = null;
    try { roundJson = JSON.parse(readFileSync(join(dir, 'round.json'), 'utf8')); } catch {}
    const valid = result.status === 0 && roundJson?.meta?.valid === true;
    const record = {
      round: entry.round,
      pair: entry.pair,
      position: entry.position,
      label: entry.label,
      attempt,
      dir: dir.slice(OUT.length + 1).replaceAll('\\', '/'),
      startedAt,
      finishedAt,
      exitCode: result.status,
      signal: result.signal ?? null,
      valid,
      errors: roundJson?.errors ?? (result.error ? [String(result.error)] : []),
      integrityFailures: roundJson?.integrityFailures ?? [],
      stdoutTail: String(result.stdout ?? '').slice(-8000),
      stderrTail: String(result.stderr ?? '').slice(-8000),
    };
    writeFileSync(logFile, `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    runOrder.attempts.push(record);
    if (valid) {
      success = record;
      runOrder.validRounds.push({
        round: entry.round, pair: entry.pair, position: entry.position, label: entry.label,
        dir: record.dir, startedAt, finishedAt,
      });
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
    ['validate', ['validate.mjs', '--evidence', OUT, '--manifest', join(OUT, 'manifest.json')]],
    ['summarize', ['summarize.mjs', '--evidence', OUT]],
    ['negatives', ['negatives.mjs', '--evidence', OUT, '--manifest', join(OUT, 'manifest.json')]],
    ['recompute', ['recompute.mjs', '--evidence', OUT, '--pair', '1']],
    ['manifest', ['manifest.mjs', '--evidence', OUT]],
  ];
  for (const [name, stepArgs] of steps) {
    const script = join(SCRIPT_ROOT, stepArgs[0]);
    if (!existsSync(script)) {
      runOrder.suiteSteps.push({ name, skipped: true, reason: 'script missing' });
      writeOrder();
      continue;
    }
    const result = spawnSync(process.execPath, [script, ...stepArgs.slice(1)], { cwd: CONTROLLER_ROOT, encoding: 'utf8', timeout: 10 * 60 * 1000 });
    runOrder.suiteSteps.push({
      name,
      exitCode: result.status,
      signal: result.signal ?? null,
      stdoutTail: String(result.stdout ?? '').slice(-10000),
      stderrTail: String(result.stderr ?? '').slice(-10000),
    });
    writeOrder();
    if (result.status !== 0) break;
  }
}
runOrder.finishedAt = new Date().toISOString();
writeOrder();
console.log(JSON.stringify({ valid: runOrder.validRounds.length, invalid: runOrder.invalidRounds, suite: runOrder.suiteSteps.map(step => ({ name: step.name, exitCode: step.exitCode, skipped: step.skipped })) }));
process.exit(runOrder.invalidRounds.length === 0 ? 0 : 1);
