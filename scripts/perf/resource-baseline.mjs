#!/usr/bin/env node
/**
 * 可复现的资源性能基线（不依赖真实 GPU、窗口或硬件）。
 *
 * 度量项分为三类：
 * - MCP tools/list 预算与序列化耗时；
 * - 归档/显示队列/事件环/审计/时间线等有界资源上限常量；
 * - 组合根模块导入耗时（启动路径冷导入）。
 *
 * 基线数据在 scripts/perf/baseline.json；超过 baseline + tolerance 即失败。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BASELINE_PATH = path.join(ROOT, 'scripts/perf/baseline.json');

export async function measureResourceBaseline({ root = ROOT, timeoutMs = 30_000 } = {}) {
  const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
  const [face, stream, archive, raw, protocol, operations, audit, timeline, flash, debugSession] = await Promise.all([
    load('host/mcp-face.js'),
    load('host/stream.js'),
    load('host/log-archive.js'),
    load('host/raw-log.js'),
    load('host/protocol.js'),
    load('host/operation-registry.js'),
    load('host/host-audit.js'),
    load('host/device-timeline.js'),
    load('host/flash-records.js'),
    load('host/debug-session.js'),
  ]);

  const serialized = JSON.stringify(face.TOOLS);
  const toolsBytes = Buffer.byteLength(serialized, 'utf8');
  const maxDescriptionChars = Math.max(...face.TOOLS.map((tool) => tool.description.length));
  const serializeStarted = performance.now();
  for (let index = 0; index < 200; index += 1) JSON.stringify(face.TOOLS);
  const serializeMs = (performance.now() - serializeStarted) / 200;

  const importStarted = performance.now();
  const mainUrl = pathToFileURL(path.join(root, 'app/main.mjs')).href;
  const importPromise = import(`${mainUrl}?baseline=${Date.now()}`);
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error(`app/main.mjs import exceeded ${timeoutMs}ms`)), timeoutMs).unref?.();
  });
  await Promise.race([importPromise, timeout]);
  const moduleImportMs = performance.now() - importStarted;

  return {
    'mcp.toolCount': face.TOOLS.length,
    'mcp.toolsBytes': toolsBytes,
    'mcp.maxDescriptionChars': maxDescriptionChars,
    'mcp.serializeMs': Number(serializeMs.toFixed(4)),
    'startup.moduleImportMs': Number(moduleImportMs.toFixed(1)),
    'stream.pendingMaxBytes': stream.DISPLAY_PENDING_MAX_BYTES,
    'stream.pendingMaxLines': stream.DISPLAY_PENDING_MAX_LINES,
    'stream.controlMaxEntries': stream.DISPLAY_CONTROL_MAX_ENTRIES,
    'stream.controlMaxBytes': stream.DISPLAY_CONTROL_MAX_BYTES,
    'stream.socketHighWatermarkBytes': stream.DISPLAY_SOCKET_HIGH_WATERMARK_BYTES,
    'archive.maxPersistQueueBytes': archive.MAX_PERSIST_QUEUE_BYTES,
    'archive.maxPersistBatchBytes': archive.MAX_PERSIST_BATCH_BYTES,
    'archive.defaultMaxProjectBytes': archive.DEFAULT_MAX_PROJECT_BYTES,
    'archive.defaultLogReadMaxBytes': archive.DEFAULT_LOG_READ_MAX_BYTES,
    'archive.maxLogReadBytes': archive.MAX_LOG_READ_BYTES,
    'raw.queueMaxBytes': raw.RAW_QUEUE_MAX_BYTES,
    'raw.defaultMaxBytesPerSession': raw.DEFAULT_RAW_MAX_BYTES_PER_SESSION,
    'raw.maxReadBytes': raw.MAX_RAW_READ_BYTES,
    'events.replayRingSize': protocol.EVENT_REPLAY_RING_SIZE,
    'events.frameMaxBytes': protocol.EVENT_FRAME_MAX_BYTES,
    'protocol.operationIdMaxChars': protocol.OPERATION_ID_MAX_CHARS,
    'operation.maxRetained': operations.DEFAULT_MAX_RETAINED,
    'operation.maxRetainedChars': operations.DEFAULT_MAX_RETAINED_CHARS,
    'audit.ringSize': audit.HOST_AUDIT_RING_SIZE,
    'timeline.maxEventsPerDevice': timeline.TIMELINE_MAX_EVENTS_PER_DEVICE,
    'timeline.maxDevices': timeline.TIMELINE_MAX_DEVICES,
    'flash.recordRingSize': flash.FLASH_RECORD_RING_SIZE,
    'debug.maxEntries': debugSession.DEBUG_MAX_ENTRIES,
    'debug.maxSteps': debugSession.DEBUG_MAX_STEPS,
  };
}

export function loadBaseline(baselinePath = BASELINE_PATH) {
  return JSON.parse(readFileSync(baselinePath, 'utf8'));
}

/** 逐项比较实际值与基线；缺项、非数值、超阈值都算失败。 */
export function evaluateBaseline(actual, baseline) {
  const violations = [];
  if (baseline === null || typeof baseline !== 'object' || baseline.schema !== 1 || typeof baseline.metrics !== 'object') {
    return { violations: ['baseline: 基线文件必须是 schema 1 且包含 metrics'], checked: 0 };
  }
  const metrics = baseline.metrics;
  for (const [name, spec] of Object.entries(metrics)) {
    if (!(name in actual) || typeof actual[name] !== 'number' || !Number.isFinite(actual[name])) {
      violations.push(`${name}: 缺少有效测量值`);
      continue;
    }
    if (spec === null || typeof spec !== 'object'
      || typeof spec.baseline !== 'number' || typeof spec.tolerance !== 'number' || spec.tolerance < 0) {
      violations.push(`${name}: 基线项必须含数值 baseline/tolerance`);
      continue;
    }
    const value = actual[name];
    if (spec.mode === 'exact') {
      if (value !== spec.baseline) {
        violations.push(`${name}: ${value} != exact baseline ${spec.baseline}`);
      }
      continue;
    }
    const max = typeof spec.max === 'number' ? spec.max : spec.baseline + spec.tolerance;
    if (typeof spec.max === 'number' && spec.max > spec.baseline + spec.tolerance) {
      violations.push(`${name}: baseline.json 的 max ${spec.max} 超过 baseline+tolerance ${spec.baseline + spec.tolerance}`);
    }
    if (value > max) {
      violations.push(`${name}: ${value} > max ${max} (baseline ${spec.baseline} + tolerance ${spec.tolerance})`);
    }
  }
  for (const name of Object.keys(actual)) {
    if (!(name in metrics)) violations.push(`${name}: 基线文件未登记该指标`);
  }
  return { violations, checked: Object.keys(metrics).length };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const actual = await measureResourceBaseline();
  if (args.has('--print')) {
    process.stdout.write(`${JSON.stringify(actual, null, 2)}\n`);
    return;
  }
  if (!existsSync(BASELINE_PATH)) {
    console.error(`resource baseline: 缺少基线文件 ${BASELINE_PATH}`);
    process.exit(2);
  }
  const baseline = loadBaseline();
  const result = evaluateBaseline(actual, baseline);
  if (args.has('--json')) {
    process.stdout.write(`${JSON.stringify({ ok: result.violations.length === 0, checked: result.checked, actual, violations: result.violations }, null, 2)}\n`);
  } else if (result.violations.length === 0) {
    console.log(`resource baseline ok: ${result.checked} metrics; mcp=${actual['mcp.toolsBytes']} B; startup=${actual['startup.moduleImportMs']} ms`);
  } else {
    console.error(`resource baseline FAILED: ${result.violations.length} violation(s)`);
    for (const violation of result.violations) console.error(`- ${violation}`);
  }
  process.exit(result.violations.length === 0 ? 0 : 1);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
