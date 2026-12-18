#!/usr/bin/env node
// 从原始证据离线生成简明中文差异报告（不逐行读日志，不需要模型）。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const evidence = resolve(option('evidence'));
const manifestPath = resolve(option('manifest', join(evidence, 'manifest.json')));
const read = name => existsSync(join(evidence, name)) ? JSON.parse(readFileSync(join(evidence, name), 'utf8')) : null;
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const environment = read('environment.json');
const order = read('run-order.json');
const validation = read('validation.json');
const compare = read('compare.json');
const summary = read('summary.json');
const negatives = read('negatives/results.json');
const recompute = read('recompute.json');
const profile = manifest.profile ?? order?.profile ?? 'formal';
const profileInfo = manifest.profiles?.[profile] ?? null;
const f = (value, digits = 2) => value === null || value === undefined || !Number.isFinite(value) ? '—' : Number(value).toFixed(digits);
const lines = [];
lines.push(`# 明窗 A/B 性能${profile === 'smoke' ? '冒烟' : '复测'}报告（自动生成）`, '');
if (profile === 'smoke' || manifest.notFormalData === true) {
  lines.push('> 本报告是冒烟结果，只验证链路、版本归属、完整性与校验器；**不能当正式性能数据**。', '');
}
lines.push('## 版本与口径', '');
lines.push(`- profile：\`${profile}\`${profileInfo === null ? '' : `，每轮 ${profileInfo.inputPerRound} 行 + ${profileInfo.extraRecords} 条模拟/工作流记录，${profileInfo.pairs} 对`}`);
lines.push(`- A：\`${manifest.groups.A.commit}\`，tree \`${manifest.groups.A.tree}\`，archive SHA256 \`${manifest.groups.A.archiveSha256}\``);
lines.push(`- B：\`${manifest.groups.B.commit}\`，tree \`${manifest.groups.B.tree}\`，archive SHA256 \`${manifest.groups.B.archiveSha256}\``);
lines.push(`- 可区分生产文件：${manifest.changedAttributionFiles?.length ?? 0} 项；运行期实际加载哈希由 validate 逐轮核对。`);
lines.push(`- 配置/工具指纹：\`${manifest.config?.fingerprint?.sha256 ?? environment?.configFingerprint?.sha256 ?? '未记录'}\``);
if (environment !== null) {
  lines.push(`- 环境：Windows ${environment.os?.release ?? '—'}，${environment.os?.cpus ?? '—'}，${environment.os?.logicalCpus ?? '—'} 逻辑核，${f((environment.os?.memoryBytes ?? 0) / 1073741824)} GiB；Node ${environment.node}；Electron ${environment.electron}（内嵌 Node ${environment.electronNode}）。`);
}
lines.push('', '## 运行顺序与有效性', '');
lines.push(`- 计划顺序：${order?.plannedOrder?.map(item => `${item.round}${item.label}`).join(' → ') ?? '—'}`);
lines.push(`- 有效轮：${order?.validRounds?.map(item => `${item.round}${item.label}`).join('、') ?? '—'}；无效轮：${order?.invalidRounds?.length ?? 0}。`);
if ((order?.attempts ?? []).some(item => !item.valid)) {
  lines.push('- 失败/重跑记录：');
  for (const item of order.attempts.filter(item => !item.valid)) {
    lines.push(`  - 第 ${item.round} 轮 ${item.label} 第 ${item.attempt} 次：exit=${item.exitCode}，errors=${JSON.stringify(item.errors).slice(0, 300)}`);
  }
}
if (validation !== null) {
  lines.push('', '## 完整性校验', '');
  lines.push(`- 结果：${validation.ok ? '通过' : '未通过'}；逐轮失败项 ${validation.failures?.length ?? 0} 个。`);
  for (const failure of (validation.failures ?? []).slice(0, 15)) lines.push(`  - ${failure.code}：${failure.message}`);
  for (const row of validation.rounds ?? []) {
    lines.push(`  - 第 ${row.round} 轮 ${row.label}：${row.ok ? '通过' : `失败 ${row.failures.length} 项（${row.failures.slice(0, 5).map(failure => failure.code).join(', ')}）`}`);
  }
}
if (summary !== null) {
  lines.push('', '## 原始轮次关键值', '');
  lines.push('| 轮次 | 版本 | Host ready ms | 冷启动挂载 ms | 窗口复开 ms | 模拟烧录 ms | 轮前/轮后整机 CPU% |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const row of summary.rawRounds ?? []) {
    lines.push(`| ${row.round} | ${row.label} | ${f(row.hostReadyMs)} | ${f(row.frontendColdMs)} | ${f(row.frontendWarmMs)} | ${f(row.flashMs)} | ${row.noiseBefore?.totalCpuPercent ?? '—'}/${row.noiseAfter?.totalCpuPercent ?? '—'} |`);
  }
}
if (compare !== null) {
  lines.push('', '## 对照结论（自动判定）', '');
  const counts = {};
  for (const row of compare.comparisons ?? []) counts[row.verdict] = (counts[row.verdict] ?? 0) + 1;
  lines.push(`- 判定分布：${Object.entries(counts).map(([key, value]) => `${key} ${value}`).join('；') || '—'}`);
  lines.push('');
  lines.push('| 指标 | A 中位 [min,max] | B 中位 [min,max] | 配对差中位 | 变化率 | 判定 |');
  lines.push('|---|---:|---:|---:|---:|---|');
  for (const row of compare.comparisons ?? []) {
    lines.push(`| ${row.metric} | ${f(row.A.median)} [${f(row.A.min)}, ${f(row.A.max)}] (n=${row.A.n}) | ${f(row.B.median)} [${f(row.B.min)}, ${f(row.B.max)}] (n=${row.B.n}) | ${f(row.pairedDiffMedian)} ${row.unit} | ${row.changePct === null ? '—' : `${f(row.changePct, 1)}%`} | ${row.verdict} |`);
  }
  lines.push('', ...(compare.caveats ?? []).map(caveat => `- ${caveat}`));
}
if (negatives !== null) {
  lines.push('', '## 负例自检', '');
  lines.push(`- 结果：${negatives.ok ? '通过（所有负例被拒绝，原件通过）' : '未通过'}`);
  for (const item of negatives.cases ?? []) lines.push(`  - ${item.name}：${item.rejected ? '拒绝' : '未拒绝'}，exit=${item.exitCode}，codes=${(item.failureCodes ?? []).slice(0, 4).join(', ')}`);
  for (const item of negatives.originals ?? []) lines.push(`  - 原件 第 ${item.round} 轮 ${item.label}：${item.accepted ? '通过' : '未通过'}`);
}
if (recompute !== null) {
  lines.push('', '## 独立复算', '');
  lines.push(`- 结果：${recompute.ok ? '通过' : '未通过'}；复算对：pair ${recompute.pair}。`);
  for (const row of recompute.allRounds ?? []) {
    lines.push(`  - 第 ${row.round} 轮 ${row.label}：持续 DOM P95 重算 ${f(row.sustainedDomP95Ms.recomputed)}ms（报告 ${f(row.sustainedDomP95Ms.reported)}），整树私有内存 ${f(row.treeMemoryMiB.sustained)} MiB，序列完整=${row.sequences.allExact}`);
  }
  for (const [label, value] of Object.entries(recompute.summaryComparison ?? {})) {
    lines.push(`  - ${label} 组中位对照：DOM P95 重算 ${f(value.sustainedDomP95Ms.recomputedMedian)} vs summary ${f(value.sustainedDomP95Ms.summaryMedian)}；整树内存 ${f(value.sustainedTreeMiB.recomputedMedian)} vs ${f(value.sustainedTreeMiB.summaryMedian)}`);
  }
}
lines.push('', '## 限制', '');
lines.push('- 输入只经过模拟串口传输；烧录只走真实 withFlashSuspended 的挂起/输出/恢复，不调用真实 serial.flash/esptool。');
lines.push('- 端口目录为空、迁移/acquire 关闭；Host ready 不含安装器、ASAR 读取与真实配置迁移。');
lines.push('- 内存为 PrivateMemorySize64 阶段末值，不是 RSS/峰值；CPU 为累计 CPU 秒差/墙钟差，100% = 一个逻辑核。');
lines.push('- DOM 只证明非零布局高度的叶节点出现，可能含 overscan，不证明视口裁剪后的可见性或屏幕像素。');
lines.push('- 3 轮/版的配对差在噪声内或方向不一致时，报告中一律标“持平/证据不足”，不强行给胜负。');
lines.push('', '## 复跑', '');
lines.push('```powershell');
lines.push(`node scripts/runtime-perf/run.mjs --profile ${profile}`);
lines.push(`node scripts/runtime-perf/validate.mjs --evidence ${evidence} --manifest ${manifestPath} --profile ${profile}`);
lines.push(`node scripts/runtime-perf/recompute.mjs --evidence ${evidence} --pair 1 --profile ${profile}`);
lines.push('```');
writeFileSync(join(evidence, 'report.md'), lines.join('\n'));
console.log(JSON.stringify({ ok: true, output: join(evidence, 'report.md'), lines: lines.length }));
