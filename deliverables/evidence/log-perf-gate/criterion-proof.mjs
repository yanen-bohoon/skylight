/**
 * 判据性质证明（只在证据里，不进仓库测试）：
 *
 * 1) 同一批真实帧样本，人为给其中一帧加 20ms「major GC 停顿」——
 *    旧判据（worst ≤ 8ms）必红，新判据（median/p95 ≤ 8ms）仍绿；
 * 2) 停顿落到 12 帧（>5%）时，新判据的 p95 也会红：不是「必然通过」的摆设；
 * 3) 真实样本的 20000/4000 中位数比值（常量成本 ≈1）。
 *
 * 用法：node criterion-proof.mjs
 */
const ws = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { performance } = await import('node:perf_hooks');
const { boot, createElement, makeRouter } = await import(`file:///${ws}/test/client-harness.mjs`);
const { LOG_ROW_HEIGHT } = await import(`file:///${ws}/client-src/lib/log-viewport.js`);
const { renderLogViewport } = await import(`file:///${ws}/client-src/ui/log-view.js`);

globalThis.h = createElement;
const booted = boot({ router: makeRouter() });
booted.locales.setActive('zh');
const t = booted.locales.service.bind('serialLog');

const FRAME_BUDGET_MS = 8;
const NOISE_FLOOR_MS = 0.25;
const viewportHeight = 600;
const frames = 180;

function syntheticSession(lineCount, overrides = {}) {
  const visibleLines = Array.from({ length: lineCount }, (_, index) => ({
    id: 900000 + index,
    text: index % 500 === 0 ? `L${index} needle` : `L${index} ${'x'.repeat(24)}`,
    hostTime: index,
    source: 'device',
  }));
  return {
    id: 'syn', path: 'COM18', visibleLines, lineCount,
    logScrollTop: 0, logViewportHeight: 0, logRowHeight: LOG_ROW_HEIGHT, logTrimToken: 0,
    logFollow: true, logFollowing: true, selectedLineIds: [], search: '',
    rawMode: true, hexView: false, ...overrides,
  };
}

function renderSynthetic(session) {
  return renderLogViewport({
    t, logModel: booted.logModel, session, emptyNode: null, children: null, logRefs: new Map(),
  });
}

function measureScroll(lineCount) {
  const session = syntheticSession(lineCount, { logFollowing: false, logFollow: false });
  const maxTop = lineCount * LOG_ROW_HEIGHT - viewportHeight;
  renderSynthetic({ ...session, logViewportHeight: viewportHeight });
  const times = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const scrollTop = Math.round((maxTop * frame) / (frames - 1));
    const started = performance.now();
    renderSynthetic({ ...session, logScrollTop: scrollTop, logViewportHeight: viewportHeight });
    times.push(performance.now() - started);
  }
  const sorted = [...times].sort((left, right) => left - right);
  return {
    times,
    median: sorted[Math.floor(sorted.length / 2)],
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1],
    worst: sorted.at(-1),
  };
}

const verdicts = (label, times) => {
  const sorted = [...times].sort((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
  const worst = sorted.at(-1);
  const oldGate = worst <= FRAME_BUDGET_MS;
  const newGate = median <= FRAME_BUDGET_MS && p95 <= FRAME_BUDGET_MS;
  console.log(`${label}: median ${median.toFixed(3)}ms / p95 ${p95.toFixed(3)}ms / worst ${worst.toFixed(3)}ms`
    + ` -> 旧判据(worst<=8) ${oldGate ? 'GREEN' : 'RED'}；新判据(median&p95<=8) ${newGate ? 'GREEN' : 'RED'}`);
  return { median, p95, worst, oldGate, newGate };
};

const large = measureScroll(20000);
const small = measureScroll(4000);

console.log('--- 1) 真实帧样本（无注入） ---');
verdicts('20000 行', large.times);
verdicts('4000 行', small.times);
const ratio = large.median / small.median;
console.log(`中位数比值 ${ratio.toFixed(2)}（上限 1.5 倍 + ${NOISE_FLOOR_MS}ms = `
  + `${(small.median * 1.5 + NOISE_FLOOR_MS).toFixed(3)}ms） -> ${large.median <= small.median * 1.5 + NOISE_FLOOR_MS ? 'GREEN' : 'RED'}`);

console.log('--- 2) 单帧 20ms 停顿（模拟 major GC 打中一帧） ---');
const oneStall = [...large.times];
const worstIndex = oneStall.indexOf(Math.max(...oneStall));
oneStall[worstIndex] += 20;
verdicts('20000 行 +1 帧 +20ms', oneStall);

console.log('--- 3) 3 帧 20ms 停顿 ---');
const threeStalls = [...large.times];
for (const index of [40, 90, 140]) threeStalls[index] += 20;
verdicts('20000 行 +3 帧 +20ms', threeStalls);

console.log('--- 4) 12 帧 20ms 停顿（>5%）：新判据的 p95 也要红 ---');
const twelveStalls = [...large.times];
for (let index = 10; index < 130; index += 10) twelveStalls[index] += 20;
verdicts('20000 行 +12 帧 +20ms', twelveStalls);

console.log('--- 5) 线性成本模拟：每行 +2µs（2 万行 = +40ms/帧） ---');
const linear = large.times.map(time => time + 20000 * 0.002);
verdicts('20000 行线性成本', linear);
