#!/usr/bin/env node
// 逐轮/整组校验器：版本归属、完整性、持久化水位、采样、截图、负例可检出。
// 负例自检时通过 --expect-label/--expect-round 强制外部身份，使“把 B 的来源换成 A”
// 无法靠自洽字段蒙混通过。
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const manifestPath = resolve(option('manifest'));
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const profileName = option('profile', 'formal');
const profile = manifest.profiles?.[profileName] ?? formalProfile();
function formalProfile() {
  return {
    name: 'formal',
    inputPerRound: 8300,
    scenarioCounts: [1000, 1000, 3000, 3000, 200, 100],
    scenarioDelays: [2, 0, 0, 0, 2, 2],
    extraRecords: 13,
    flashProgressLines: 11,
    rawBytes: 664000,
    minRoundsPerLabel: 3,
  };
}
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

// 从原始数组重算，而不是信任 round.json 里预先算好的 summary 字段；
// 负例（删一行/重复一行）必须能让这里报错。
function recomputeSequence(ids, first, count) {
  const list = Array.isArray(ids) ? ids : [];
  const expected = Array.from({ length: count }, (_, index) => first + index);
  const filtered = list.filter(id => id >= first && id < first + count);
  const unique = new Set(filtered);
  return {
    n: list.length,
    filtered: filtered.length,
    unique: unique.size,
    missingCount: expected.filter(id => !unique.has(id)).length,
    duplicateCount: filtered.length - unique.size,
    outOfOrder: filtered.reduce((total, id, index) => total + (index > 0 && id <= filtered[index - 1] ? 1 : 0), 0),
    exact: JSON.stringify(filtered) === JSON.stringify(expected),
    firstId: list.length === 0 ? null : list[0],
    lastId: list.length === 0 ? null : list[list.length - 1],
  };
}
function nearestRank(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}

function validateRound(round, options = {}) {
  const failures = [];
  const add = (code, message, detail = null) => failures.push({ code, message, ...(detail === null ? {} : { detail }) });
  const label = options.expectLabel ?? round?.meta?.label;
  const expectedRound = options.expectRound ?? round?.meta?.round;
  const group = manifest.groups?.[label];
  if (group === undefined) {
    add('manifest-group-missing', `manifest 没有 ${label} 组`);
    return { ok: false, failures };
  }
  if (round?.schema !== 'skylight-runtime-retest-round/1') add('schema', 'round schema 不符');
  if (round?.meta?.label !== label) add('label-mismatch', `round label=${round?.meta?.label} 与期望 ${label} 不符`);
  if (options.expectRound !== undefined && round?.meta?.round !== expectedRound) {
    add('round-number-mismatch', `round=${round?.meta?.round} 与期望 ${expectedRound} 不符`);
  }
  if (round?.meta?.commit !== group.commit) add('commit-mismatch', `commit=${round?.meta?.commit} 与 ${label} 快照 ${group.commit} 不符`);
  if (round?.meta?.profile !== undefined && round.meta.profile !== profileName) add('profile-mismatch', `round profile=${round.meta.profile} 与校验 profile=${profileName} 不符`);
  const expectedFingerprint = manifest.config?.fingerprint?.sha256;
  if (expectedFingerprint !== undefined && round?.config?.fingerprint?.sha256 !== expectedFingerprint) {
    add('config-fingerprint', '轮次配置/工具指纹与 manifest 不符，结果不可直接比较');
  }
  if (round?.meta?.tree !== group.tree) add('tree-mismatch', `tree=${round?.meta?.tree} 与 ${label} 快照 ${group.tree} 不符`);
  if (round?.meta?.archiveSha256 !== group.archiveSha256) add('archive-snapshot-mismatch', '快照 archive SHA256 与 manifest 不符');
  if (round?.meta?.expected?.commit !== group.commit) add('expected-commit-mismatch', 'meta.expected.commit 与 manifest 不符');
  if (round?.meta?.expected?.tree !== group.tree) add('expected-tree-mismatch', 'meta.expected.tree 与 manifest 不符');

  const host = round?.versionAttribution?.host;
  if (host === undefined) add('host-attribution-missing', '缺少 Host 版本归属');
  else {
    if (host.commit !== group.commit) add('host-commit-mismatch', `Host 实际提交 ${host.commit} 与 ${group.commit} 不符`);
    if (host.tree !== group.tree) add('host-tree-mismatch', 'Host 实际 tree 与快照不符');
    if (host.archiveSha256 !== group.archiveSha256) add('host-archive-mismatch', 'Host 快照 archive 与 manifest 不符');
    for (const row of host.loadedHashes ?? []) {
      if (group.attributionHashes[row.path] !== row.sha256) add('host-loaded-hash-mismatch', `Host 实际加载 ${row.path} 哈希与 ${label} 快照不符`, { path: row.path, expected: group.attributionHashes[row.path], actual: row.sha256 });
    }
  }
  const shell = round?.versionAttribution?.shell;
  if (shell === undefined) add('shell-attribution-missing', '缺少壳入口归属');
  else {
    for (const [path, key] of [['shell/main.mjs', 'entrySha256'], ['client.js', 'clientSha256']]) {
      if (shell[key] !== group.attributionHashes[path]) add('shell-loaded-hash-mismatch', `${path} 实际加载哈希与 ${label} 快照不符`, { path, expected: group.attributionHashes[path], actual: shell[key] });
    }
  }
  const frontend = round?.versionAttribution?.frontendResource;
  if (frontend === undefined || frontend.ok !== true) add('frontend-resource-missing', '未取到实际加载的前端 client.js');
  else {
    if (frontend.sha256 !== group.attributionHashes['client.js']) add('frontend-resource-hash-mismatch', '实际加载 frontend client.js 哈希与快照不符', { expected: group.attributionHashes['client.js'], actual: frontend.sha256 });
    if (frontend.expectedSha256 !== group.attributionHashes['client.js']) add('frontend-resource-expected-mismatch', 'frontend 期望哈希与 manifest 不符');
  }
  const warmFrontend = round?.versionAttribution?.frontendResourceWarm;
  if (warmFrontend !== undefined && warmFrontend.sha256 !== group.attributionHashes['client.js']) add('frontend-resource-warm-hash-mismatch', '窗口复开时实际加载 frontend client.js 哈希不符');
  const differing = round?.versionAttribution?.differingFiles ?? [];
  if (differing.length === 0) add('version-not-distinguishable', 'A/B 没有可区分文件');
  for (const row of differing) {
    if (row.this !== group.attributionHashes[row.path]) add('version-differing-hash-mismatch', `区分文件 ${row.path} 的本版本哈希与 manifest 不符`);
    if (row.this === row.other) add('version-differing-equal', `区分文件 ${row.path} 在 A/B 相同`);
  }

  if (round?.homeGuard?.emptyBeforeStart !== true) add('home-not-empty', '每轮临时 home 启动前不为空');
  if (round?.homeGuard?.removed !== true) add('home-not-removed', '每轮临时 home 未清理');
  if (round?.homeGuard?.hostDirectory !== true) add('host-directory-mismatch', 'Host 发现目录不在本轮临时 home');
  if (round?.assertions?.hostListenerOwnedByHost !== true) add('host-listener-unverified', 'Host 监听端归属未验证或不属于 Host PID');
  if (round?.assertions?.shellUnderTemp !== true) add('shell-profile-not-isolated', 'Electron appData/userData 不在本轮临时目录');
  if (round?.assertions?.versionDistinguishable !== true) add('version-distinguishable-false', '运行期版本区分断言失败');
  if (round?.assertions?.sourceUnchanged !== true) add('source-changed', '轮次运行前后快照哈希变化');
  for (const [key, list] of [['sourceIntegrityBefore', round?.sourceIntegrityBefore], ['sourceIntegrityAfter', round?.sourceIntegrityAfter]]) {
    if (list === undefined) add('source-integrity-missing', `缺少 ${key}`);
    else if ((list.changed ?? []).length > 0 || (list.attributedChanged ?? []).length > 0) add('source-integrity-failed', `${key} 检测到变化`, { changed: list.changed, attributed: list.attributedChanged });
  }
  if (round?.meta?.valid !== true) add('round-invalid', 'round.meta.valid 不为 true');
  if ((round?.errors ?? []).length > 0) add('round-errors', 'round.errors 非空', { errors: round.errors });
  if ((round?.integrityFailures ?? []).length > 0) add('integrity-failures', 'round.integrityFailures 非空', { failures: round.integrityFailures });

  const facts = round?.shell?.facts ?? {};
  if (facts.visible !== 'visible') add('window-not-visible', `窗口 visibilityState=${facts.visible}`);
  if (!(facts.outerWidth > 0 && facts.outerHeight > 0)) add('window-size-missing', '窗口尺寸未记录');
  if (typeof facts.href !== 'string' || !facts.href.endsWith('/shell/window.html')) add('window-entry-mismatch', '窗口入口不是快照 shell/window.html');
  if (round?.clockSkewMs === undefined || Math.abs(round.clockSkewMs.pageMinusControllerMs ?? 999999) >= 100) {
    add('clock-skew', '控制器与渲染层时钟偏差未记录或超过 100ms');
  }

  const scenarios = round?.scenarios ?? [];
  const expectedNames = ['sustained-concurrent', 'burst-concurrent', 'slow-agent', 'slow-websocket', 'agent-reconnect', 'flash-recovery'];
  if (scenarios.length !== 6) add('scenario-count', `场景数 ${scenarios.length} != 6`);
  else {
    let first = 0;
    for (let index = 0; index < 6; index += 1) {
      const scenario = scenarios[index];
      const name = expectedNames[index];
      const count = profile.scenarioCounts[index];
      const delay = profile.scenarioDelays[index];
      if (scenario.name !== name) add('scenario-name', `第 ${index + 1} 段是 ${scenario.name}，期望 ${name}`);
      if (scenario.count !== count) add('scenario-count-mismatch', `${name} count=${scenario.count} 期望 ${count}`);
      if (scenario.first !== first) add('scenario-first', `${name} first=${scenario.first} 期望 ${first}`);
      if (scenario.delayMs !== delay) add('scenario-delay', `${name} delay=${scenario.delayMs} 期望 ${delay}`);
      if ((scenario.device?.sentAt ?? []).length !== count) add('injection-timestamps', `${name} 注入时间戳数 ${(scenario.device?.sentAt ?? []).length} != ${count}`);
      if (scenario.device?.injectedLines !== count || scenario.device?.injectedBytes !== count * 80) add('injection-count', `${name} 实际注入数/字节不符`);
      if (scenario.deviceDeliveredBytes + scenario.deviceQueuedChunks * 80 !== count * 80) add('injection-accounting', `${name} delivered+queued 与注入字节不符`);
      if (scenario.wsIds?.exact !== true) add('ws-sequence', `${name} WS 序列不精确`, scenario.wsIds);
      if (scenario.mcpIdIntegrity?.exact !== true) add('mcp-sequence', `${name} MCP 序列不精确`, scenario.mcpIdIntegrity);
      if (scenario.wsIds?.filtered !== count) add('ws-count', `${name} WS 收到 ${scenario.wsIds?.filtered} != ${count}`);
      if (scenario.mcpIdIntegrity?.filtered !== count) add('mcp-count', `${name} MCP 收到 ${scenario.mcpIdIntegrity?.filtered} != ${count}`);
      for (const key of ['missingCount', 'duplicateCount', 'outOfOrder']) {
        if (scenario.wsIds?.[key] !== 0) add(`ws-${key}`, `${name} WS ${key}=${scenario.wsIds?.[key]}`);
        if (scenario.mcpIdIntegrity?.[key] !== 0) add(`mcp-${key}`, `${name} MCP ${key}=${scenario.mcpIdIntegrity?.[key]}`);
      }
      if (scenario.receivedTextMatches !== true) add('ws-content', `${name} WS 文本内容不符`, { mismatches: scenario.wsContentMismatches });
      if (scenario.mcpTextMatches !== true) add('mcp-content', `${name} MCP 文本内容不符`, { mismatches: scenario.mcpContentMismatches });
      const recomputedWs = recomputeSequence(scenario.receivedIds, first, count);
      const recomputedMcp = recomputeSequence(scenario.mcpIds, first, count);
      if (recomputedWs.exact !== true) add('ws-raw-sequence', `${name} 原始 receivedIds 重算不精确`, recomputedWs);
      if (recomputedMcp.exact !== true) add('mcp-raw-sequence', `${name} 原始 mcpIds 重算不精确`, recomputedMcp);
      for (const key of ['n', 'filtered', 'missingCount', 'duplicateCount', 'outOfOrder', 'exact']) {
        if (scenario.wsIds?.[key] !== recomputedWs[key]) add('ws-summary-tampered', `${name} wsIds.${key} 与原始数组重算不符`, { stored: scenario.wsIds?.[key], recomputed: recomputedWs[key] });
        if (scenario.mcpIdIntegrity?.[key] !== recomputedMcp[key]) add('mcp-summary-tampered', `${name} mcpIdIntegrity.${key} 与原始数组重算不符`, { stored: scenario.mcpIdIntegrity?.[key], recomputed: recomputedMcp[key] });
      }
      const expectedLines = Array.from({ length: count }, (_, index) => `B${String(first + index).padStart(8, '0')} ${'x'.repeat(68)}`);
      if ((scenario.receivedTexts ?? []).length !== count) add('ws-text-count', `${name} WS 文本行数 ${(scenario.receivedTexts ?? []).length} != ${count}`);
      else {
        const mismatchedText = scenario.receivedTexts.findIndex((text, index) => text !== expectedLines[index]);
        if (mismatchedText >= 0) add('ws-text-raw', `${name} 第 ${mismatchedText} 行 WS 文本与期望不符`, { actual: scenario.receivedTexts[mismatchedText], expected: expectedLines[mismatchedText] });
      }
      if (scenario.receivedTextSha256 !== sha256(Buffer.from(expectedLines.join('\n')))) add('ws-text-hash', `${name} WS 文本哈希与重算不符`);
      if (scenario.receivedTextSha256 !== scenario.expectedTextSha256) add('ws-content-hash', `${name} WS 文本哈希不符`);
      const mcpRawLines = (scenario.mcpTexts ?? [])
        .flatMap(chunk => String(chunk).split('\n'))
        .map(line => line.replace(/\r$/, ''))
        .filter(line => /^B\d{8} /.test(line))
        .filter(line => {
          const id = Number(line.slice(1, 9));
          return id >= first && id < first + count;
        });
      if (mcpRawLines.length !== count || mcpRawLines.some((line, index) => line !== expectedLines[index])) {
        add('mcp-text-raw', `${name} MCP 原始文本行与期望不符`, { actual: mcpRawLines.length, expected: count, firstMismatch: mcpRawLines.findIndex((line, index) => line !== expectedLines[index]) });
      }
      const domLatencies = (scenario.domEvents ?? [])
        .filter(event => event.id >= first && event.id < first + count)
        .map(event => event.at - scenario.device?.sentAt?.[event.id - first])
        .filter(value => Number.isFinite(value));
      const domP50 = nearestRank(domLatencies, 0.5);
      const domP95 = nearestRank(domLatencies, 0.95);
      if ((scenario.domLatency?.n ?? 0) !== domLatencies.length) add('dom-summary-n', `${name} DOM 样本数与原始事件重算不符`, { stored: scenario.domLatency?.n, recomputed: domLatencies.length });
      if (scenario.domLatency?.p50 !== domP50) add('dom-summary-p50', `${name} DOM P50 与原始事件重算不符`, { stored: scenario.domLatency?.p50, recomputed: domP50 });
      if (scenario.domLatency?.p95 !== domP95) add('dom-summary-p95', `${name} DOM P95 与原始事件重算不符`, { stored: scenario.domLatency?.p95, recomputed: domP95 });
      if (!(scenario.domLatency?.n > 0)) add('dom-empty', `${name} DOM 样本为空（不得记 0）`);
      if (scenario.domObservationIncludesLast !== true) add('dom-last-missing', `${name} 末行未在 DOM 观测中出现`);
      if (scenario.assertions?.deviceQueueDrainedAtEnd !== true) add('device-queue', `${name} 阶段末设备队列未排空`);
      if (scenario.hostStats === undefined) add('host-stats-missing', `${name} 缺少阶段末 Host 统计`);
      if (name === 'slow-agent') {
        const stop = scenario.stopRead;
        if (stop === undefined || stop === null || stop.kind !== 'agent-stop-read') add('agent-stop-read-missing', 'Agent 停读区间未记录');
        else {
          if (stop.requestedMs !== 1200) add('agent-stop-read-duration', 'Agent 停读请求不是约 1.2s');
          if (!(stop.firstMcpReadAfterStopMs >= 0)) add('agent-stop-read-read', '恢复后首次 MCP 读未记录');
        }
      }
      if (name === 'slow-websocket') {
        const pause = scenario.stopRead;
        if (pause === undefined || pause === null || pause.kind !== 'observer-socket-stop-read') add('observer-stop-missing', '观察端停读未记录');
        else {
          if (pause.frontendConsumedWhilePaused !== true) add('observer-frontend-not-consumed', '观察端停读期间前端未继续消费');
          if (pause.wsCaughtUpAfterResume !== true) add('observer-not-caught-up', '观察端恢复后未补齐');
          if (!/not a renderer stall/i.test(pause.note ?? '')) add('observer-note', '观察端停读未声明不是渲染进程卡顿验证');
        }
      }
      if (name === 'agent-reconnect') {
        const reconnect = round.reconnect;
        if (reconnect === undefined) add('reconnect-missing', '缺少 Agent 重连记录');
        else {
          if (reconnect.tokenRotated !== true) add('reconnect-token', '重连未换发项目令牌');
          if (reconnect.oldClientDestroyed !== true) add('reconnect-destroy', '旧 HTTP 客户端未销毁');
          if (reconnect.sequenceContinued !== true) add('reconnect-sequence', '重连后未按原游标续读');
          if (reconnect.firstIdAfter !== first) add('reconnect-first-id', `重连后首条 ${reconnect.firstIdAfter} != ${first}`);
          if (reconnect.newLocalPortCount <= 0) add('reconnect-new-port', '重连后没有新 TCP 连接端口记录');
        }
      }
      if (name === 'flash-recovery') {
        const flash = round.flash;
        if (flash === undefined) add('flash-missing', '缺少烧录模拟记录');
        else {
          if (flash.ok !== true || flash.simulated !== true) add('flash-result', '模拟烧录未成功返回');
          if (flash.frontendTextHasSimulated !== true) add('flash-frontend', '前端未出现模拟进度反馈');
          const states = (flash.stateEvents ?? []).map(event => `${event.phase}:${event.state}`);
          if (!states.includes('before:connected')) add('flash-state-before', '烧录前会话状态不是 connected');
          if (!states.includes('suspended:flashing')) add('flash-state-suspended', '烧录中未观察到真实 flashing 状态');
          if (!states.includes('after:connected')) add('flash-state-after', '烧录后未观察到恢复 connected');
          if ((flash.simulatedPercents ?? []).join(',') !== '0,10,20,30,40,50,60,70,80,90,100') add('flash-progress', '模拟进度不是 0..100 每 10%');        }
      }
      first += count;
    }
  }

  const archive = round?.archive;
  const inputTotal = profile.scenarioCounts.reduce((total, count) => total + count, 0);
  if (archive === undefined) add('archive-missing', '缺少归档读回');
  else {
    if (archive.idsExact !== true) add('archive-ids', '归档 8300 序号不精确');
    if (archive.contentExact !== true) add('archive-content', '归档行内容不精确', { missing: archive.bLineMissingCount, mismatch: archive.bLineMismatchCount });
    if (archive.benchmarkLines !== inputTotal) add('archive-benchmark-lines', `归档 B 行 ${archive.benchmarkLines} != ${inputTotal}`);
    if (archive.bLineCount !== inputTotal) add('archive-bline-count', `归档可解析 B 行 ${archive.bLineCount} != ${inputTotal}`);
    if (archive.badRecords !== 0) add('archive-bad-records', `归档有 ${archive.badRecords} 条坏 JSON 记录`);
    if (archive.recordCount !== inputTotal + profile.extraRecords) add('archive-record-count', `归档记录 ${archive.recordCount} != ${inputTotal + profile.extraRecords}`);
    if (archive.recordKinds?.rx !== inputTotal) add('archive-rx-kind', `归档 rx 记录 ${archive.recordKinds?.rx} != ${inputTotal}`);
    if (archive.recordKinds?.flash !== profile.flashProgressLines) add('archive-flash-kind', `归档 flash 记录 ${archive.recordKinds?.flash} != ${profile.flashProgressLines}`);
    if (archive.simulatedProgressLines !== profile.flashProgressLines) add('archive-flash-lines', '归档模拟进度行数不符');
    if (Array.isArray(archive.bLineIds) && JSON.stringify(archive.bLineIds) !== JSON.stringify(Array.from({ length: inputTotal }, (_, index) => index))) {
      add('archive-bline-ids', '归档 B 行 ID 序列不精确');
    }
    if (!Array.isArray(archive.bLineIds)) add('archive-bline-ids-missing', '缺少归档 B 行 ID 原始序列，无法离线复算');
    const kindSum = Object.values(archive.recordKinds ?? {}).reduce((total, value) => total + value, 0);
    if (kindSum !== archive.recordCount) add('archive-kind-sum', `归档记录分类计数 ${kindSum} != recordCount ${archive.recordCount}`);
  }

  const finalPersistence = round?.scenarios?.at(-1)?.hostStats?.persistence;
  if (finalPersistence === undefined) add('persistence-missing', '缺少最终持久化统计');
  else {
    const expectedLines = inputTotal + profile.extraRecords;
    if (finalPersistence.acceptedLines !== expectedLines) add('persistence-accepted', `accepted=${finalPersistence.acceptedLines} != ${expectedLines}`);
    if (finalPersistence.persistedLines !== expectedLines) add('persistence-persisted', `persisted=${finalPersistence.persistedLines} != ${expectedLines}`);
    if (!(finalPersistence.durableLines <= finalPersistence.persistedLines)) add('persistence-durable', 'durable > persisted');
    if (finalPersistence.rejectedLines !== 0) add('persistence-rejected', `rejected=${finalPersistence.rejectedLines}`);
    if (finalPersistence.failure !== null) add('persistence-failure', '持久化 failure 非 null', finalPersistence.failure);
  }
  const finalRaw = round?.scenarios?.at(-1)?.hostStats?.raw;
  if (finalRaw === undefined) add('raw-missing', '缺少 raw 统计');
  else {
    if (finalRaw.available !== true) add('raw-unavailable', 'raw 不可用');
    if (finalRaw.streamBytes !== profile.rawBytes) add('raw-stream-bytes', `raw streamBytes=${finalRaw.streamBytes}`);
    if (finalRaw.persistedBytes !== profile.rawBytes) add('raw-persisted-bytes', `raw persistedBytes=${finalRaw.persistedBytes}`);
    if (finalRaw.lostBytes !== 0) add('raw-lost-bytes', `raw lostBytes=${finalRaw.lostBytes}`);
    if (finalRaw.lostChunks !== 0) add('raw-lost-chunks', `raw lostChunks=${finalRaw.lostChunks}`);
  }
  const shutdown = round?.shutdown;
  if (shutdown === undefined) add('shutdown-missing', '缺少正常关闭排空记录');
  else {
    if (shutdown.hostGone?.gone !== true) add('shutdown-host-gone', 'Host 关闭后进程未退出');
    if (shutdown.hostExit?.code !== 0) add('shutdown-host-exit', `Host 退出码 ${shutdown.hostExit?.code}`);
    for (const [key, stats] of [['before', shutdown.stats?.before], ['after', shutdown.stats?.after]]) {
      if (stats?.persistence === undefined) { add(`shutdown-${key}-missing`, `关闭${key}统计缺失`); continue; }
      if (stats.persistence.acceptedLines !== inputTotal + profile.extraRecords) add(`shutdown-${key}-accepted`, `关闭${key} accepted 不符`);
      if (stats.persistence.persistedLines !== inputTotal + profile.extraRecords) add(`shutdown-${key}-persisted`, `关闭${key} persisted 不符`);
      if (!(stats.persistence.durableLines <= stats.persistence.persistedLines)) add(`shutdown-${key}-durable`, `关闭${key} durable > persisted`);
      if (stats.persistence.drainTimedOut === true) add(`shutdown-${key}-drain`, `关闭${key} 排空超时`);
    }
  }

  const requiredPhases = ['idle-start', 'idle-end', 'sustained-concurrent-start', 'sustained-concurrent', 'burst-concurrent-start', 'burst-concurrent', 'slow-agent-start', 'slow-agent', 'slow-websocket-start', 'slow-websocket', 'agent-reconnect-start', 'agent-reconnect', 'flash-recovery-start', 'flash-recovery', 'warm-frontend'];
  const samples = round?.samples ?? [];
  for (const phase of requiredPhases) {
    const sample = samples.find(row => row.phase === phase);
    if (sample === undefined) add('sample-missing', `缺少采样点 ${phase}`);
    else if ((sample.processes ?? []).length === 0) add('sample-empty', `采样点 ${phase} 进程为空`);
    else {
      if (!sample.processes.some(process => process.Id === round?.host?.pid)) add('sample-host-missing', `采样点 ${phase} 缺少 Host 进程`);
      const shellPids = new Set([round?.shell?.pid, round?.shellWarm?.pid].filter(Number.isInteger));
      if (!sample.processes.some(process => shellPids.has(process.Id))) add('sample-shell-missing', `采样点 ${phase} 缺少壳进程`);
    }
  }

  if (round?.screenshot?.kind !== 'cdp-page-capture') add('screenshot-missing', '缺少真实窗口 CDP 截图');
  else {
    if (!(round.screenshot.bytes > 1000)) add('screenshot-size', '截图过小');
    if (!(round.screenshot.png?.width > 0 && round.screenshot.png?.height > 0)) add('screenshot-png', '截图 PNG 尺寸缺失');
    const badge = round.screenshot.badgeText ?? '';
    if (!badge.includes(label) || !badge.includes(String(round?.meta?.round))) add('screenshot-badge', '截图运行号/版本标记不符');
  }
  if (options.artifactsDir !== null && options.artifactsDir !== undefined) {
    for (const [key, value] of [['cdp', round?.screenshot], ['os', round?.screenshotOs]]) {
      if (value?.path === undefined) continue;
      if (key === 'os' && value.ok !== true) continue;
      const file = join(options.artifactsDir, value.path);
      if (!existsSync(file)) { add(`screenshot-file-${key}`, `截图文件不存在: ${value.path}`); continue; }
      const bytes = readFileSync(file);
      if (value.sha256 !== undefined && sha256(bytes) !== value.sha256) add(`screenshot-hash-${key}`, `截图文件哈希不符: ${value.path}`);
      if (value.bytes !== undefined && bytes.length !== value.bytes) add(`screenshot-bytes-${key}`, `截图文件大小不符: ${value.path}`);
    }
  }

  const scriptHashes = round?.environment?.scripts ?? [];
  for (const row of scriptHashes) {
    const expected = manifest.scriptHashes?.[row.name];
    if (expected !== undefined && row.sha256 !== expected) add('script-drift', `脚本 ${row.name} 哈希与 manifest 不符`, { expected, actual: row.sha256 });
  }
  if (round?.environment?.electronPackage !== manifest.environment?.electron) add('electron-version', 'Electron 版本与 manifest 不符');
  if (round?.host?.versions?.electron !== manifest.environment?.electron) add('host-electron-version', 'Host 进程报告的 Electron 版本与 manifest 不符');
  if (round?.host?.versions?.node !== manifest.environment?.electronNode) add('host-node-version', 'Host 进程报告的 Electron 内 Node 版本与 manifest 不符');

  const serialized = JSON.stringify(round);
  for (const forbidden of ['x-skylight-token', '"token":', '"agentToken":']) {
    if (serialized.includes(forbidden) && forbidden !== 'x-skylight-token') add('token-leak', `原始数据疑似包含 ${forbidden}`);
  }
  return { ok: failures.length === 0, failures, stats: { scenarios: scenarios.length, label, round: round?.meta?.round } };
}

  const roundPath = option('round');
const evidenceDir = option('evidence');
const noArtifacts = args.includes('--no-artifacts');
if (roundPath !== null) {
  const round = JSON.parse(readFileSync(resolve(roundPath), 'utf8'));
  const options = {
    expectLabel: option('expect-label'),
    expectRound: option('expect-round') === null ? undefined : Number(option('expect-round')),
    artifactsDir: noArtifacts ? null : (option('artifacts-dir') === null ? dirname(resolve(roundPath)) : resolve(option('artifacts-dir'))),
  };
  const result = validateRound(round, options);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
if (evidenceDir !== null) {
  const root = resolve(evidenceDir);
  const order = JSON.parse(readFileSync(join(root, 'run-order.json'), 'utf8'));
  const rounds = order.validRounds ?? [];
  const failures = [];
  const perRound = [];
  const byLabel = { A: [], B: [] };
  for (const entry of rounds) {
    const file = join(root, entry.dir, 'round.json');
    if (!existsSync(file)) { failures.push({ code: 'round-file-missing', message: file }); continue; }
    const round = JSON.parse(readFileSync(file, 'utf8'));
    const result = validateRound(round, { expectLabel: entry.label, expectRound: entry.round, artifactsDir: join(root, entry.dir) });
    perRound.push({ dir: entry.dir, label: entry.label, round: entry.round, ok: result.ok, failures: result.failures });
    if (!result.ok) failures.push({ code: 'round-invalid', round: entry.round, label: entry.label, failures: result.failures });
    byLabel[entry.label].push(round);
  }
  for (const label of ['A', 'B']) {
    if (byLabel[label].length < profile.minRoundsPerLabel) failures.push({ code: 'rounds-missing', message: `${label} 只有 ${byLabel[label].length} 个有效轮` });
  }
  const expectedOrder = [];
  for (let pair = 1; pair <= (profile.pairs ?? 3); pair += 1) expectedOrder.push(...(pair % 2 === 1 ? ['A', 'B'] : ['B', 'A']));
  const labels = rounds.map(entry => entry.label).join('');
  if (labels !== expectedOrder.join('')) failures.push({ code: 'order', message: `运行顺序 ${labels} != ${expectedOrder.join('')}` });
  for (let index = 1; index < rounds.length; index += 1) {
    if (rounds[index].startedAt < rounds[index - 1].finishedAt) failures.push({ code: 'overlap', message: `轮次 ${rounds[index].round} 与上一轮重叠` });
  }
  const all = [...byLabel.A, ...byLabel.B];
  const geometries = new Set(all.map(round => `${round.shell?.facts?.outerWidth}x${round.shell?.facts?.outerHeight}/${round.shell?.facts?.innerWidth}x${round.shell?.facts?.innerHeight}/${round.shell?.facts?.visible}`));
  if (geometries.size > 1) failures.push({ code: 'window-inconsistent', message: `窗口尺寸/可见状态不一致: ${[...geometries].join(' | ')}` });
  const engines = new Set(all.map(round => `${round.meta?.hostEngine}/${round.meta?.agentTransport}`));
  if (engines.size > 1) failures.push({ code: 'engine-inconsistent', message: `Host/MCP 传输不一致: ${[...engines].join(' | ')}` });
  const electronVersions = new Set(all.map(round => round.host?.versions?.electron));
  if (electronVersions.size > 1) failures.push({ code: 'electron-inconsistent', message: `Electron 版本不一致: ${[...electronVersions].join(' | ')}` });
  for (const label of ['A', 'B']) {
    const group = byLabel[label];
    for (const path of manifest.changedAttributionFiles ?? []) {
      const hashes = new Set(group.map(round => round.versionAttribution?.differingFiles?.find(row => row.path === path)?.this));
      if (hashes.size > 1) failures.push({ code: 'version-drift-within-group', message: `${label} 组内 ${path} 哈希不一致` });
    }
  }
  const result = { ok: failures.length === 0, profile: profile.name, checkedAt: new Date().toISOString(), rounds: perRound, failures };
  writeFileSync(join(root, 'validation.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ok: result.ok, failures: failures.slice(0, 20), rounds: perRound.map(row => ({ round: row.round, label: row.label, ok: row.ok, failureCount: row.failures.length })) }, null, 2));
  process.exit(result.ok ? 0 : 1);
}
console.error('用法: validate.mjs --round <round.json> --manifest <manifest.json> [--expect-label A|B] [--expect-round N] | --evidence <dir>');
process.exit(2);
