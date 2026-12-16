#!/usr/bin/env node
/**
 * Review-only probe (not part of the repo): how long a click waits while a
 * flooded pane repaints, and how long the disconnect call itself takes.
 *
 * Everything after a repaint sits in the same synchronous queue as a click, so
 * the delay of a `setTimeout(0)` probe is what a click would wait.
 *
 * Run: node scripts/_review-click-latency.mjs [seconds]
 */
import { performance } from 'node:perf_hooks';
import { boot, prepare, makeRouter, sessionList } from '../test/client-harness.mjs';

const SECONDS = Number(process.argv[2] ?? 4);
const FRAME_MS = 33;
const LINES_PER_FRAME = 30; // 900 lines/s
const CHARS = 1000;

const router = makeRouter({
  'serialLog/session/list': { ok: true, value: { sessions: sessionList(['s1']) } },
});
const booted = await prepare(boot({ router }));
const socket = booted.sockets.find(item => item.path.includes('sessionId=s1'));
booted.locales.setActive('zh');
const t = booted.locales.service.bind('serialLog');
const renderPanelTree = () => booted.main.component({ t, model: booted.model, logModel: booted.logModel });

let renders = 0;
let renderMs = 0;
let worstRenderMs = 0;
booted.logModel.subscribe(() => {
  const started = performance.now();
  renderPanelTree();
  const ms = performance.now() - started;
  renders += 1;
  renderMs += ms;
  worstRenderMs = Math.max(worstRenderMs, ms);
});

const clickDelays = [];
const clickProbe = setInterval(() => {
  const asked = performance.now();
  setTimeout(() => { clickDelays.push(performance.now() - asked); }, 0);
}, 200);

const publishSamples = [];
const publishProbe = setInterval(() => {
  const started = performance.now();
  booted.logModel.toggleAutoScroll('s1');
  publishSamples.push(performance.now() - started);
}, 500);

const line = index => ({ text: `T: ${'A'.repeat(CHARS - 3)}${index}`, hostTime: Date.now() });
let sent = 0;
const startedAt = performance.now();
const pump = setInterval(() => {
  const batch = [];
  for (let index = 0; index < LINES_PER_FRAME; index += 1) {
    batch.push(line(sent));
    sent += 1;
  }
  socket.message({ type: 'data', lines: batch });
}, FRAME_MS);

await new Promise(resolve => setTimeout(resolve, SECONDS * 1000));
clearInterval(pump);
clearInterval(clickProbe);
clearInterval(publishProbe);
const elapsedMs = performance.now() - startedAt;

// A plain immediate publish (what pause / filter / search / clear / switch all
// do) during the flood: the throttle does not apply to those.
const publishStart = performance.now();
booted.logModel.setAutoScroll(false, 's1');
const immediatePublishMs = performance.now() - publishStart;
const snapshotStart = performance.now();
booted.logModel.getSnapshot();
const getSnapshotMs = performance.now() - snapshotStart;

// The click that disconnects: how long does the handler's own work take?
const closeStart = performance.now();
const closing = booted.logModel.closeSession('s1');
const closeSyncMs = performance.now() - closeStart;
await closing;
const closeTotalMs = performance.now() - closeStart;
const closeCalls = booted.calls.filter(call => call.endpoint === 'serialLog/session/close').length;

const sorted = [...clickDelays].sort((a, b) => a - b);
const percentile = p => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]);
const round = value => Number(value.toFixed(2));

console.log(JSON.stringify({
  seconds: round(elapsedMs / 1000),
  linesSent: sent,
  repaints: renders,
  repaintsPerSecond: round(renders / (elapsedMs / 1000)),
  renderAvgMs: round(renderMs / Math.max(1, renders)),
  renderWorstMs: round(worstRenderMs),
  renderDutyPercent: round((renderMs / elapsedMs) * 100),
  clickProbes: clickDelays.length,
  clickDelayMs: { avg: round(clickDelays.reduce((a, b) => a + b, 0) / Math.max(1, clickDelays.length)), p95: round(percentile(95)), worst: round(Math.max(0, ...clickDelays)) },
  closeHandlerSyncMs: round(closeSyncMs),
  immediatePublishMs: round(immediatePublishMs),
  publishSamples: publishSamples.map(round),
  getSnapshotMs: round(getSnapshotMs),
  closeTotalMs: round(closeTotalMs),
  closeRpcCalls: closeCalls,
}, null, 2));
