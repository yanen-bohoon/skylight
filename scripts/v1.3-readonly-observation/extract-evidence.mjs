/**
 * v1.3 item 130 证据抽取器（可复跑，替代此前手工整理）。
 *
 * 输入：`deliverables/evidence/v13-readonly/shots-report.json`（真 Electron 剧本原始探针）。
 * 输出：
 *  - `scenario-results.json`：全部剧本的调用快照、DOM 探针、measure；
 *  - `s3-old-scene.json`：S3「结束后查看」展开现场的单条记录；
 *  - `s5-natural-discovery.json`：P1 返工的自然发现两轮 TX 与 TTL 过期撤回。
 *
 * 只读证据文件、不接触 Host/设备；缺字段或断言不成立时直接失败，不生成"看起来对"的摘要。
 *
 * 用法：node scripts/v1.3-readonly-observation/extract-evidence.mjs
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../../', import.meta.url);
const EVIDENCE = new URL('deliverables/evidence/v13-readonly/', ROOT);
const readJson = (name) => JSON.parse(readFileSync(new URL(name, EVIDENCE), 'utf8'));
const writeJson = (name, value) => {
  writeFileSync(fileURLToPath(new URL(name, EVIDENCE)), `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};

const report = readJson('shots-report.json');
if (!Array.isArray(report)) throw new Error('shots-report.json 必须是剧本数组');
const byId = new Map(report.map((record) => [record.id, record]));
const need = (id) => {
  const record = byId.get(id);
  if (record === undefined) throw new Error(`shots-report.json 缺少剧本 ${id}`);
  if (record.ok !== true) throw new Error(`剧本 ${id} 未成功`);
  return record;
};

const callsOf = (record) => (Array.isArray(record.calls) ? record.calls : []);
const debugCallsOf = (record) => callsOf(record).filter((action) => typeof action === 'string' && action.startsWith('debug.'));
const hostCallSnapshotsOf = (record) => (record.steps?.results ?? [])
  .filter((step) => step.step === 'hostCalls')
  .map((step) => step.calls ?? []);
const probesOf = (record) => (record.steps?.results ?? [])
  .filter((step) => step.step === 'eval' && Number.isInteger(step.debugRecordCount))
  .map((probe) => ({
    debugRecordCount: probe.debugRecordCount,
    debugChipCount: probe.debugChipCount,
    debugHintCount: probe.debugHintCount,
    panes: (probe.panes ?? []).map((pane) => ({
      id: pane.id,
      records: pane.recordsCount,
      recordsOpen: pane.recordsOpen,
      recordKeys: pane.recordKeys,
      recordsTruncated: pane.recordsTruncated ?? null,
      hint: pane.hintKind,
      logHeight: pane.logHeight,
    })),
    scenes: (probe.records ?? [])
      .filter((row) => row.scene !== null && row.scene !== undefined)
      .map((row) => ({
        key: row.key,
        open: row.open,
        operationId: row.scene.operationId,
        snapshotId: row.scene.snapshotId,
        snapshotState: row.scene.snapshot?.state ?? null,
        sourcePc: row.scene.snapshot?.sourcePc ?? null,
        sourceSymbol: row.scene.snapshot?.sourceSymbol ?? null,
        registers: row.scene.snapshot?.registers ?? [],
        variables: row.scene.snapshot?.variables ?? [],
        gaps: row.scene.gaps ?? {},
      })),
  }));

const scenarios = report.map((record) => ({
  id: record.id,
  ok: record.ok === true,
  screenshot: String(record.file ?? '').split(/[\\/]/).at(-1) ?? null,
  viewport: record.viewport,
  state: record.state,
  calls: callsOf(record),
  debugCalls: debugCallsOf(record),
  hostCallSnapshots: hostCallSnapshotsOf(record),
  probes: probesOf(record),
  measures: record.measures ?? null,
}));

writeJson('scenario-results.json', {
  scenarioCount: scenarios.length,
  ok: scenarios.filter((scenario) => scenario.ok).length,
  generatedBy: 'node scripts/v1.3-readonly-observation/extract-evidence.mjs',
  source: 'shots-report.json',
  records: scenarios,
});

/* S3：结束后查看，展开旧 capture 现场。 */
const s3 = need('V13-S3-AFTER-END');
const s3Probe = probesOf(s3).at(-1);
const s3Capture = s3Probe?.scenes.find((scene) => scene.key === 'op:op-after-cap-01');
if (s3Capture === undefined) throw new Error('S3 展开后的探针里没有 op:op-after-cap-01');
const s3Raw = (s3.steps?.results ?? []).filter((step) => step.step === 'eval').at(-1)?.records
  ?.find((row) => row.key === 'op:op-after-cap-01');
writeJson('s3-old-scene.json', {
  scenario: 'V13-S3-AFTER-END',
  screenshot: String(s3.file ?? '').split(/[\\/]/).at(-1) ?? null,
  hostCallSnapshots: hostCallSnapshotsOf(s3),
  debugCalls: debugCallsOf(s3),
  captureRecord: {
    key: s3Capture.key,
    open: s3Capture.open,
    operationId: s3Capture.operationId,
    snapshotId: s3Capture.snapshotId,
    session: s3Raw?.scene?.session ?? null,
    generation: s3Raw?.scene?.generation ?? null,
    snapshotState: s3Capture.snapshotState,
    sourcePc: s3Capture.sourcePc,
    sourceSymbol: s3Capture.sourceSymbol,
    sourceLine: s3Raw?.scene?.snapshot?.sourceLine ?? null,
    stopReason: s3Raw?.scene?.snapshot?.stopReason ?? null,
    registers: s3Capture.registers,
    variables: s3Capture.variables,
    memory: s3Raw?.scene?.snapshot?.memory ?? [],
    gaps: s3Capture.gaps,
    sceneText: s3Raw?.scene?.text ?? null,
  },
});

/* P1 返工：自然发现两轮 TX + TTL 过期撤回。 */
const discovery = need('V13-S5-NATURAL-DISCOVERY');
const ttl = need('V13-S5-NATURAL-TTL-WITHDRAW');
const discoveryProbes = probesOf(discovery);
const ttlProbes = probesOf(ttl);
const discoveryCalls = hostCallSnapshotsOf(discovery);
const ttlCalls = hostCallSnapshotsOf(ttl);
const discoveryKeys = discoveryProbes[0]?.panes.find((pane) => pane.id === 's1')?.recordKeys ?? [];
const ttlLast = ttlProbes.at(-1);
const ttlCaptureStates = (ttlLast?.scenes ?? [])
  .filter((scene) => scene.key.includes('-cap'))
  .map((scene) => ({ key: scene.key, snapshotState: scene.snapshotState, registers: scene.registers.length }));
const roundKeys = (round) => discoveryKeys.filter((key) => key.includes(`-${round}-`));
const natural = {
  scenario: ['V13-S5-NATURAL-DISCOVERY', 'V13-S5-NATURAL-TTL-WITHDRAW'],
  screenshots: [discovery.file, ttl.file].map((file) => String(file ?? '').split(/[\\/]/).at(-1) ?? null),
  discovery: {
    hostCallSnapshots: discoveryCalls,
    callsBeforeAfterExpandSame: discoveryCalls.length >= 2
      && JSON.stringify(discoveryCalls[0]) === JSON.stringify(discoveryCalls[1]),
    debugCalls: debugCallsOf(discovery),
    rounds: [1, 2].map((round) => ({
      round,
      keys: roundKeys(round),
      complete: roundKeys(round).length === 4
        && roundKeys(round)[0].endsWith('-open')
        && roundKeys(round)[1].endsWith('-cap')
        && roundKeys(round)[2].endsWith('-exp')
        && roundKeys(round)[3].endsWith('-close'),
    })),
    panes: discoveryProbes[0]?.panes ?? [],
    recordCount: discoveryProbes[0]?.debugRecordCount ?? null,
    deDuplicated: discoveryProbes[0]?.debugRecordCount === 8 && discoveryProbes.at(-1)?.debugRecordCount === 8,
    chips: discoveryProbes[0]?.debugChipCount ?? null,
    hints: discoveryProbes[0]?.debugHintCount ?? null,
    captureScenes: (discoveryProbes[0]?.scenes ?? []).filter((scene) => scene.key.includes('-cap')),
  },
  ttlWithdraw: {
    hostCallSnapshots: ttlCalls,
    callsBeforeAfterExpandSame: ttlCalls.length >= 2 && JSON.stringify(ttlCalls[0]) === JSON.stringify(ttlCalls[1]),
    debugCalls: debugCallsOf(ttl),
    recordCount: ttlLast?.debugRecordCount ?? null,
    captureStates: ttlCaptureStates,
    allCapturesExpired: ttlCaptureStates.length === 2 && ttlCaptureStates.every((row) => row.snapshotState === 'expired' && row.registers === 0),
    gaps: (ttlLast?.scenes ?? []).filter((scene) => scene.key.includes('-cap')).map((scene) => ({
      key: scene.key,
      variables: scene.gaps?.variables ?? null,
      registers: scene.gaps?.registers ?? null,
    })),
  },
};
if (natural.discovery.recordCount !== 8) throw new Error('自然发现应补齐两轮共 8 条记录');
if (natural.discovery.rounds.some((round) => round.complete !== true)) throw new Error('自然发现缺少完整的 open→capture→exp→close 轮次');
if (natural.discovery.panes.find((pane) => pane.id === 's2')?.records !== 0) throw new Error('接收端不应串台出现调试记录');
if (natural.discovery.callsBeforeAfterExpandSame !== true) throw new Error('自然发现展开记录不应新增 Host 调用');
if (natural.ttlWithdraw.allCapturesExpired !== true) throw new Error('TTL 到期后 capture 现场应撤回为 expired 且不再显示寄存器');
if (natural.discovery.debugCalls.length > 0 || natural.ttlWithdraw.debugCalls.length > 0) throw new Error('窗口剧本不得出现 debug.* 调用');
writeJson('s5-natural-discovery.json', natural);

console.log(`scenario-results.json: ${scenarios.length}/${scenarios.length} scenarios`);
console.log('s3-old-scene.json: 1 capture scene');
console.log(`s5-natural-discovery.json: records=${natural.discovery.recordCount}, ttlExpired=${natural.ttlWithdraw.captureStates.length}`);
