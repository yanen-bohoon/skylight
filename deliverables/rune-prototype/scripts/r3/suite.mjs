#!/usr/bin/env node
// R3 交替配对复测编排：Electron（稳定版 0.4.0 安装版壳） vs Rune（冻结提交 release），
// 4 对 AB/BA/AB/BA = 8 轮；每轮独立隔离 Host/home/profile，串行执行，保留异常值。
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus, release, totalmem } from 'node:os';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, '..', '..', '..', '..');
const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const flag = name => args.includes(`--${name}`);

const OUT_ROOT = resolve(option('out', join(REPO, 'deliverables', 'rune-prototype', 'evidence', 'r3', 'rounds')));
const PAIRS = Number(option('pairs', '4'));
const DURATION = option('duration', '20');
const SETTLE_MS = option('settle-ms', '1500');
const CONFIG_PATH = resolve(option('config', join(REPO, 'scripts', 'runtime-perf', 'runtime-perf.longline.config.json')));
const SNAPSHOT = resolve(option('snapshot', 'D:\\rune-r3-work\\host-snapshot'));
const EXE = option('exe', 'D:\\rune-target\\release\\rune-skylight-prototype.exe');
const INSTALLED = option('installed', 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\Skylight.exe');
const FREEZE = option('freeze', '');
const KEEP_WORK = flag('keep-work');
const ONLY_PAIR = Number(option('only-pair', '0'));
const ONLY_POSITION = option('only-position', '');
const RUN_TAG = option('run-tag', new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14));

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const hashFile = path => (existsSync(path) ? { path, bytes: statSync(path).size, sha256: sha256(readFileSync(path)) } : { path, missing: true });
const nowIso = () => new Date().toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!existsSync(CONFIG_PATH)) throw new Error(`missing config: ${CONFIG_PATH}`);
if (!existsSync(join(SNAPSHOT, '.baseline-source.json'))) throw new Error(`missing host snapshot marker: ${SNAPSHOT}`);
if (!existsSync(EXE)) throw new Error(`missing Rune release exe: ${EXE}`);
if (!existsSync(INSTALLED)) throw new Error(`missing installed Electron app: ${INSTALLED}`);

const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8' }).trim();
const head = git('rev-parse', 'HEAD');
const status = git('status', '--short');
const snapshotMarker = JSON.parse(readFileSync(join(SNAPSHOT, '.baseline-source.json'), 'utf8'));
if (FREEZE !== '' && head !== FREEZE && status === '') {
  // 允许在冻结提交之后做证据提交前的测量；记录实际 HEAD/冻结值，由报告说明。
  console.warn(`HEAD ${head} != freeze ${FREEZE} (worktree clean=${status === ''})`);
}
const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
mkdirSync(OUT_ROOT, { recursive: true });

const osInfo = (() => {
  try {
    const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const raw = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; @{os=[System.Environment]::OSVersion.VersionString; caption=(Get-CimInstance Win32_OperatingSystem).Caption; gpu=@(Get-CimInstance Win32_VideoController | Select-Object Name,CurrentHorizontalResolution,CurrentVerticalResolution); cpu=@(Get-CimInstance Win32_Processor | Select-Object Name,NumberOfLogicalProcessors)} | ConvertTo-Json -Depth 5 -Compress'], { encoding: 'utf8', windowsHide: true }).trim();
    return JSON.parse(raw);
  } catch (error) { return { error: String(error?.message ?? error) }; }
})();

function noise() {
  try {
    const ps = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const raw = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
      `$cpu=(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime; $p=@(Get-Process -Name node,electron,Skylight,rune-skylight-prototype -ErrorAction SilentlyContinue | Group-Object ProcessName | Select-Object Name,Count); @{totalCpuPercent=$cpu;processCounts=$p;capturedAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json -Depth 4 -Compress`], { encoding: 'utf8', windowsHide: true }).trim();
    return JSON.parse(raw);
  } catch (error) { return { error: String(error?.message ?? error) }; }
}

const startedAt = nowIso();
const plan = [];
const order = [];
for (let pair = 1; pair <= PAIRS; pair += 1) {
  const labels = pair % 2 === 1 ? ['electron', 'rune'] : ['rune', 'electron'];
  for (let position = 1; position <= 2; position += 1) {
    const app = labels[position - 1];
    const sequence = order.length + 1;
    const tag = `p${pair}-${position}-${app}`;
    const outDir = join(OUT_ROOT, tag);
    const planned = { sequence, pair, position, app, tag, outDir, plannedOrder: labels.join('->') };
    plan.push(planned);
    if (ONLY_PAIR > 0 && pair !== ONLY_PAIR) continue;
    if (ONLY_POSITION !== '' && position !== Number(ONLY_POSITION)) continue;
    if (existsSync(outDir)) {
      // 重跑单轮时只清理由本编排创建的固定输出目录
      rmSync(outDir, { recursive: true, force: true });
    }
    const childArgs = [
      join(SCRIPT_DIR, 'run-round.mjs'),
      '--app', app,
      '--tag', tag,
      '--out', outDir,
      '--config', CONFIG_PATH,
      '--snapshot', SNAPSHOT,
      '--exe', EXE,
      '--installed', INSTALLED,
      '--duration', String(DURATION),
      '--settle-ms', String(SETTLE_MS),
      '--work-root', option('work-root', 'D:\\rune-r3-work'),
    ];
    if (FREEZE !== '') childArgs.push('--expect-commit', FREEZE);
    if (KEEP_WORK) childArgs.push('--keep-work');
    const beganAt = Date.now();
    console.log(`ROUND_START ${sequence}/${PAIRS * 2} ${tag} (${app})`);
    const result = spawnSync(process.execPath, childArgs, { cwd: REPO, encoding: 'utf8', timeout: 10 * 60 * 1000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    let round = null;
    try { round = JSON.parse(readFileSync(join(outDir, 'round.json'), 'utf8')); } catch {}
    const entry = {
      ...planned,
      startedAt: new Date(beganAt).toISOString(),
      endedAt: nowIso(),
      elapsedMs: Date.now() - beganAt,
      exitCode: result.status,
      signal: result.signal,
      stdoutTail: (result.stdout ?? '').slice(-2000),
      stderrTail: (result.stderr ?? '').slice(-4000),
      roundJson: round === null ? null : 'round.json',
      summary: round === null ? null : {
        errors: round.errors?.length ?? null,
        warnings: round.warnings?.length ?? null,
        frontendPrivate: round.sampler?.memoryLast?.frontend_private ?? null,
        treePrivate: round.sampler?.memoryLast?.tree_private ?? null,
        frontendCorePercent: round.sampler?.endpointsFromCsv?.frontend_core_percent ?? null,
        treeCorePercent: round.sampler?.endpointsFromCsv?.tree_core_percent ?? null,
        frameIntervalP50: round.frames?.intervalsMs?.p50 ?? null,
        frameIntervalP95: round.frames?.intervalsMs?.p95 ?? null,
        frames: round.frames?.displayedFrames ?? round.frames?.presentedWithTimestamp ?? null,
      },
    };
    order.push(entry);
    console.log(`ROUND_END ${tag} exit=${result.status} ${result.status === 0 ? JSON.stringify(entry.summary) : ''}`);
    if (result.status !== 0) {
      console.error(result.stderr?.slice(-1500) ?? '');
    }
    // 轮间留 2s 让系统安静
    await sleep(2000);
  }
}

const runOrder = {
  schema: 'skylight-r3-run-order/1',
  startedAt,
  finishedAt: nowIso(),
  runTag: RUN_TAG,
  freezeCommitArg: FREEZE || null,
  repoHeadAtStart: head,
  worktreeCleanAtStart: status === '',
  node: process.version,
  execPath: process.execPath,
  platform: process.platform,
  os: osInfo,
  host: { release: release(), cpus: cpus()[0]?.model ?? null, logicalCpus: cpus().length, memoryBytes: totalmem() },
  paths: {
    config: hashFile(CONFIG_PATH),
    hostSnapshot: { root: SNAPSHOT, label: snapshotMarker.label, commit: snapshotMarker.commit, tree: snapshotMarker.tree, archiveSha256: snapshotMarker.archiveSha256 },
    runeExe: hashFile(EXE),
    installedElectron: hashFile(INSTALLED),
    scripts: Object.fromEntries(['run-round.mjs', 'window-facts.ps1', 'suite.mjs', 'summarize.mjs'].map(name => {
      const path = join(SCRIPT_DIR, name);
      return [name, existsSync(path) ? hashFile(path) : { path, missing: true }];
    })),
    perfSampler: hashFile(join(REPO, 'deliverables', 'rune-prototype', 'scripts', 'perf-sampler.ps1')),
    perfScript: hashFile(join(REPO, 'deliverables', 'rune-prototype', 'scripts', 'perf-p4.ps1')),
    hostFixtureLoad: hashFile(join(REPO, 'deliverables', 'rune-prototype', 'scripts', 'host-fixture-load.mjs')),
  },
  loadProfile: config.loadProfile ?? null,
  pairs: PAIRS,
  plannedRounds: PAIRS * 2,
  plan,
  order,
  noiseBefore: noise(),
  noiseAfter: noise(),
};
writeFileSync(join(OUT_ROOT, 'run-order.json'), JSON.stringify(runOrder, null, 2) + '\n');
console.log(`RUN_ORDER ${join(OUT_ROOT, 'run-order.json')}`);
console.log(JSON.stringify({ rounds: order.length, failed: order.filter(e => e.exitCode !== 0).length, runTag: RUN_TAG }));
process.exit(order.every(e => e.exitCode === 0) ? 0 : 1);
