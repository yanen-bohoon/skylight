/**
 * debug_experiment 的纯计算部分（L0）。
 *
 * v2.0 §6 把“样本是否有效”和“窗口/状态机”分开：这里只算事件间隔、缺口、通过/异常，
 * 不订阅串口、不碰硬件、不建计时器。后续接真实事件源时复用同一份计算，避免 Host
 * 里出现第二套“均值/异常”口径。
 *
 * 关键口径：
 * - 6 个事件形成 5 个间隔，不是 6 个；首个事件只建立基准。
 * - 序号跳变或超过缺口阈值的间隔无效；无效间隔保留在样本里但不参与统计。
 * - 无有效样本不能判通过。
 * - 主机到达时间只能说明主机观测间隔；结果里显式标注时钟域。
 */

export const EXPERIMENT_CLOCK = 'host-observed';

export const COMPARE_OPS = Object.freeze(['gt', 'gte', 'lt', 'lte', 'eq']);

export function compareOf(op, value, threshold) {
  switch (op) {
    case 'gt': return value > threshold;
    case 'gte': return value >= threshold;
    case 'lt': return value < threshold;
    case 'lte': return value <= threshold;
    case 'eq': return value === threshold;
    default: return false;
  }
}

/**
 * 事件数组 → 间隔样本。
 *
 * 时间域优先使用 `hostMonotonic`（同一次主机启动内的单调时钟）；事件没有单调时间时
 * 退到 `hostTime` 墙钟并在样本/结果里如实标注 `host-observed`。墙钟回拨（end < start）
 * 不夹成 0，而是 `deltaMs:null`、`valid:false`、`invalidReason:'clock-rollback'`。
 *
 * @param {Array<{hostTime?: number, hostMonotonic?: number, time?: number, seq?: number}>} events
 * @param {{ gapThresholdMs?: number }} [options]
 */
export function intervalsFromEvents(events, { gapThresholdMs = null } = {}) {
  const list = Array.isArray(events) ? events : [];
  const samples = [];
  for (let index = 1; index < list.length; index += 1) {
    const previous = list[index - 1];
    const current = list[index];
    const monotonic = Number.isFinite(previous?.hostMonotonic) && Number.isFinite(current?.hostMonotonic);
    const start = monotonic
      ? previous.hostMonotonic
      : (Number.isFinite(previous?.hostTime) ? previous.hostTime : previous?.time);
    const end = monotonic
      ? current.hostMonotonic
      : (Number.isFinite(current?.hostTime) ? current.hostTime : current?.time);
    const hasTime = Number.isFinite(start) && Number.isFinite(end);
    const rawDelta = hasTime ? end - start : null;
    const rollback = rawDelta !== null && rawDelta < 0;
    const deltaMs = rawDelta !== null && !rollback ? rawDelta : null;
    const seqGap = Number.isInteger(previous?.seq) && Number.isInteger(current?.seq)
      ? current.seq - previous.seq > 1
      : false;
    const timeGap = deltaMs !== null && Number.isFinite(gapThresholdMs) && deltaMs > gapThresholdMs;
    const valid = deltaMs !== null && !seqGap && !timeGap;
    const sample = {
      index: index,
      fromSeq: Number.isInteger(previous?.seq) ? previous.seq : null,
      toSeq: Number.isInteger(current?.seq) ? current.seq : null,
      deltaMs,
      valid,
      clock: monotonic ? 'host-monotonic' : 'host-observed',
      ...rollback ? { rawDeltaMs: rawDelta } : {},
    };
    if (!valid) {
      sample.invalidReason = rollback
        ? 'clock-rollback'
        : seqGap ? 'sequence-gap' : timeGap ? 'time-gap' : 'time-unknown';
    }
    samples.push(sample);
  }
  return samples;
}

/** 有效样本的 min/max/mean；没有有效样本时三项都是 null。 */
export function intervalStats(samples) {
  const values = samples.filter((sample) => sample.valid && Number.isFinite(sample.deltaMs)).map((sample) => sample.deltaMs);
  if (values.length === 0) return { count: 0, min: null, max: null, mean: null };
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    count: values.length,
    min: Math.min(...values),
    max: Math.max(...values),
    mean: Math.round((sum / values.length) * 1000) / 1000,
  };
}

/**
 * 按比较规则汇总一次实验。
 *
 * 时钟域由实际参与计算的样本决定：事件有 `hostMonotonic` 时标注 `host-monotonic`，
 * 只用主机到达墙钟时标注 `host-observed`。结果同时给出有效/通过/异常/无效计数，
 * 其中 `passedCount = validCount - abnormalCount`（异常样本是有效样本的子集）。
 *
 * @param {{
 *   events: Array<object>,
 *   compare: { metric?: string, op: string, threshold: number },
 *   gapThresholdMs?: number | null,
 *   onGap?: 'invalidate' | 'fail',
 *   status?: string,
 * }} input
 */
export function summarizeExperiment({ events, compare, gapThresholdMs = null, onGap = 'invalidate', status = 'completed' } = {}) {
  const list = Array.isArray(events) ? events : [];
  const samples = intervalsFromEvents(list, { gapThresholdMs });
  const stats = intervalStats(samples);
  const invalid = samples.filter((sample) => !sample.valid);
  const abnormal = samples.filter((sample) => sample.valid && compareOf(compare?.op, sample.deltaMs, compare?.threshold));
  const noSamples = stats.count === 0;
  const gapFailed = onGap === 'fail' && invalid.length > 0;
  const clock = samples.length > 0 && samples.every((sample) => sample.clock === 'host-monotonic')
    ? 'host-monotonic'
    : 'host-observed';
  const precision = clock === 'host-monotonic'
    ? 'millisecond host monotonic time; not device time'
    : 'millisecond host wall arrival time; not device time';
  const passedCount = Math.max(0, stats.count - abnormal.length);
  return {
    status,
    clock,
    precision,
    eventCount: list.length,
    intervalCount: samples.length,
    validCount: stats.count,
    invalidCount: invalid.length,
    abnormalCount: abnormal.length,
    passedCount,
    minMs: stats.min,
    maxMs: stats.max,
    meanMs: stats.mean,
    // 无样本不能判通过；缺口导致失败时也不通过。
    pass: !noSamples && !gapFailed && abnormal.length === 0,
    verdict: noSamples ? 'no_samples' : gapFailed ? 'gap_failed' : abnormal.length === 0 ? 'pass' : 'abnormal',
    samples,
    abnormal,
    invalid,
    timeoutRetainsSamples: true,
  };
}
