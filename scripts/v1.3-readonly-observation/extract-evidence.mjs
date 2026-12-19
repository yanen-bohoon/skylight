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
import assert from 'node:assert/strict';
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
        stopState: row.stopState,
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

assert.equal(scenarios.length, 10);
for (const scenario of scenarios) {
  assert.equal(scenario.ok, true, scenario.id);
  assert.deepEqual(scenario.debugCalls, [], scenario.id);
}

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
const discoveryKeys = discoveryProbes.at(-2)?.panes.find((pane) => pane.id === 's1')?.recordKeys ?? [];
const ttlLast = ttlProbes.at(-1);
const ttlCaptureStates = (ttlLast?.scenes ?? [])
  .filter((scene) => scene.key.includes('-cap'))
  .map((scene) => ({ key: scene.key, snapshotState: scene.snapshotState, registers: scene.registers.length }));
const roundKeys = (round) => discoveryKeys.filter((key) => key.includes(`-${round}-`));
// 布置窗格后的首次空读作为屏障。各拍只取既有轮询，最后才允许展开。
function verifyBeats(record, probes, calls, devices) {
  const phases = ['empty', 'first', 'stopping', 'complete'];
  if (devices === 1) phases.push('expired');
  const steps = record.steps.results;
  const start = steps.findIndex((step) => step.step === 'fixture');
  assert.deepEqual(steps.slice(start).map((step) => step.step), [
    ...phases.flatMap(() => ['fixture', 'wait', 'hostCalls', 'eval']),
    'click', 'wait', 'hostCalls', 'eval',
  ]);
  assert.deepEqual(steps.filter((step) => step.step === 'fixture').map((step) => step.phase), phases);
  assert.equal(probes.length, phases.length + 1);
  assert.equal(calls.length, probes.length);
  assert.deepEqual(calls.at(-1), calls.at(-2));
  const poll = ['devices.list', ...Array(devices).fill('devices.state')];
  return phases.map((phase, index) => {
    const probe = probes[index];
    const delta = calls[index].slice(index ? calls[index - 1].length : -poll.length);
    // sessions.list 属于窗口已有的会话刷新，与设备读取独立。
    assert.deepEqual(delta.filter((name) => name !== 'sessions.list'), poll);
    assert.equal(probe.debugRecordCount, [0, 4, 8, 8, 8][index]);
    assert.equal(probe.debugHintCount, phase === 'stopping' ? 1 : 0);
    const keys = probe.panes.find((pane) => pane.id === 's1').recordKeys;
    assert.deepEqual(keys, discoveryKeys.slice(0, probe.debugRecordCount));
    if (devices === 2) assert.equal(probe.panes.find((pane) => pane.id === 's2').records, 0);
    const stops = probe.scenes.filter((scene) => scene.key.endsWith('-close')).map((scene) => scene.stopState);
    const captures = probe.scenes.filter((scene) => scene.key.endsWith('-cap'));
    assert.equal(captures.length, probe.debugRecordCount / 4);
    assert.deepEqual(stops, captures.map((_, i) => i === 1 && phase === 'stopping' ? 'stopping' : 'cleanup-complete'));
    for (const scene of captures) {
      assert.equal(scene.snapshotState, phase === 'expired' ? 'expired' : 'available');
      assert.equal(scene.registers.length, phase === 'expired' ? 0 : 3);
      assert.equal(scene.variables.length > 0, phase !== 'expired');
      if (phase === 'expired') {
        assert.equal(scene.gaps.variables.state, 'expired');
        assert.equal(scene.gaps.registers.state, 'expired');
      }
    }
    return { phase, keys, stops, registers: captures.map((scene) => scene.registers.length), delta };
  });
}

const natural = {
  scenario: ['V13-S5-NATURAL-DISCOVERY', 'V13-S5-NATURAL-TTL-WITHDRAW'],
  screenshots: [discovery.file, ttl.file].map((file) => String(file ?? '').split(/[\\/]/).at(-1) ?? null),
  discovery: {
    beats: verifyBeats(discovery, discoveryProbes, discoveryCalls, 2),
    hostCallSnapshots: discoveryCalls,
    callsBeforeAfterExpandSame: discoveryCalls.length >= 2
      && JSON.stringify(discoveryCalls.at(-2)) === JSON.stringify(discoveryCalls.at(-1)),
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
    panes: discoveryProbes.at(-2)?.panes ?? [],
    recordCount: discoveryProbes.at(-2)?.debugRecordCount ?? null,
    deDuplicated: discoveryProbes.at(-2)?.debugRecordCount === 8 && discoveryProbes.at(-1)?.debugRecordCount === 8,
    chips: discoveryProbes.at(-2)?.debugChipCount ?? null,
    hints: discoveryProbes.at(-2)?.debugHintCount ?? null,
    captureScenes: (discoveryProbes.at(-2)?.scenes ?? []).filter((scene) => scene.key.includes('-cap')),
  },
  ttlWithdraw: {
    beats: verifyBeats(ttl, ttlProbes, ttlCalls, 1),
    hostCallSnapshots: ttlCalls,
    callsBeforeAfterExpandSame: ttlCalls.length >= 2 && JSON.stringify(ttlCalls.at(-2)) === JSON.stringify(ttlCalls.at(-1)),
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
