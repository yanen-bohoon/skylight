/**
 * 批次 1A：独立状态轴的投影。
 *
 * 上位 §3 要求六条轴分别报告，每个值带 `source` / `observedAt` / 有效期 / 不可用原因；
 * 断连立即让实时值失效，但保留带时间的最后观测。本模块只做这一件事：
 *
 * ```text
 * observe(axis, { value, source, observedAt, ttlMs })
 *   → 一条带时间戳的观测
 * snapshot(now)
 *   → 当前值。超过 validUntil 的值回落 unknown + unavailableReason:'stale'，
 *     并把过期的那次观测放进 lastObservation（不删除历史）
 * disconnect(at)
 *   → 六条轴全部立即变 unknown + unavailableReason:'disconnected'，
 *     每条轴保留 lastObservation
 * ```
 *
 * **CPU 不许在目标不可达时报 halted**：`observe('cpu', 'halted')` 会先看同一时刻的
 * `target`/`probe` 轴；目标不是 `reachable`（或探针不是 `available`）时，这次观测被
 * 记成 `unknown`，原因是 `target-absent` / `target-unknown` / `probe-absent`。这是
 * 结构性保证，不靠调用方自觉。
 *
 * L0：纯数据与纯函数；只 import L0（`device-model.js`）。
 */

import {
  AXIS_TTL_MS,
  AXIS_VALUES,
  DeviceModelError,
  OBSERVATION_AXES,
} from './device-model.js';
import { generationVerdict } from './session-state.js';

const DEFAULT_SOURCE = 'host:unknown';

function assertAxis(axis) {
  if (!OBSERVATION_AXES.includes(axis)) {
    throw new DeviceModelError('device/invalid', `未知状态轴 ${String(axis)}`);
  }
  return axis;
}

function assertNow(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new DeviceModelError('device/invalid', `${label} 必须是非负整数（epoch 毫秒）`);
  }
  return value;
}

function assertValue(axis, value) {
  if (!AXIS_VALUES[axis].includes(value)) {
    throw new DeviceModelError(
      'device/invalid',
      `${axis} 轴的取值必须是 ${AXIS_VALUES[axis].join(' / ')} 之一`,
    );
  }
  return value;
}

function cleanSource(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DeviceModelError('device/invalid', '状态观测必须带非空 source');
  }
  return value.trim();
}

function cleanReason(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DeviceModelError('device/invalid', 'unavailableReason 必须是非空字符串或 null');
  }
  return value.trim();
}

/** 一条轴视图的只读投影。 */
function axisView(entry) {
  return Object.freeze({
    value: entry.value,
    source: entry.source,
    observedAt: entry.observedAt,
    ttlMs: entry.ttlMs,
    validUntil: entry.validUntil,
    unavailableReason: entry.unavailableReason ?? null,
    lastObservation: entry.lastObservation ?? null,
  });
}

function observationSummary(entry) {
  return Object.freeze({
    value: entry.value,
    source: entry.source,
    observedAt: entry.observedAt,
  });
}

/** 最后一次观测：失效条目不覆盖更早的已知值，但「unknown」本身也是一次观测。 */
function lastObservationOf(entry) {
  if (entry === undefined || entry === null) return null;
  if (entry.lastObservation !== null && entry.lastObservation !== undefined) return entry.lastObservation;
  return observationSummary(entry);
}

/**
 * 六条独立状态轴的观测存储。
 *
 * 时间由构造参数或每次调用显式给；测试用固定时钟，主机用 `Date.now`。
 */
export class StateProjection {
  #entries = new Map();
  #now;
  #generation = null;
  // 每个 Channel（会话）各自的代次：不同会话的 generation 相互独立，不能拿旧会话
  // 的高代次把新会话的低代次断连/观测当 stale 丢弃（RFC §2.1/§2.3.2）。
  #channelGenerations = new Map();

  constructor({ now = Date.now } = {}) {
    if (typeof now !== 'function') throw new TypeError('StateProjection now 必须是函数');
    this.#now = now;
  }

  /** 当前投影代次（未观测前为 null）；传 channelKey 时返回该 Channel 自己的代次。 */
  currentGeneration(channelKey = undefined) {
    if (typeof channelKey === 'string' && channelKey !== '') {
      return this.#channelGenerations.has(channelKey) ? this.#channelGenerations.get(channelKey) : null;
    }
    return this.#generation;
  }

  /**
   * 显式推进投影代次（重连/重枚举/新 bootEpoch 后由调用方先推进，再把新代次观测写入）。
   * 回退返回 stale，不改变当前代次；相等是幂等。带 channelKey 时只推进该 Channel。
   */
  advanceGeneration(generation, channelKey = undefined) {
    if (!Number.isInteger(generation) || generation < 0) {
      throw new DeviceModelError('device/invalid', 'generation 必须是非负整数');
    }
    const hasChannel = typeof channelKey === 'string' && channelKey !== '';
    const current = hasChannel
      ? (this.#channelGenerations.has(channelKey) ? this.#channelGenerations.get(channelKey) : null)
      : this.#generation;
    if (current !== null && generation < current) {
      return { ok: false, stale: true, reason: 'stale-generation', generation: current };
    }
    if (hasChannel) this.#channelGenerations.set(channelKey, generation);
    else this.#generation = generation;
    return { ok: true, stale: false, reason: null, generation };
  }

  /**
   * generation 门（RFC §2.3.2）：旧代次观测/失效/断连一律丢弃，不得更新当前六轴；
   * 新代次推进当前值；未来代次是协议错误。
   *
   * 传入 channelKey 时按该 Channel 自己的代次比较（旧会话 gen5 不影响新会话 gen1
   * 的离线断连）；不传时保留设备全局代次比较（直接投影 API/旧调用方）。
   */
  #gate(generation, channelKey = undefined) {
    if (generation === undefined || generation === null) return { ok: true };
    if (!Number.isInteger(generation) || generation < 0) {
      throw new DeviceModelError('device/invalid', 'generation 必须是非负整数');
    }
    const hasChannel = typeof channelKey === 'string' && channelKey !== '';
    if (hasChannel) {
      const current = this.#channelGenerations.has(channelKey) ? this.#channelGenerations.get(channelKey) : null;
      if (current === null) {
        this.#channelGenerations.set(channelKey, generation);
        return { ok: true };
      }
      const verdict = generationVerdict(current, generation);
      if (verdict.ok) {
        this.#channelGenerations.set(channelKey, generation);
        return { ok: true };
      }
      if (verdict.stale) return { ok: false, stale: true };
      throw new DeviceModelError(
        'device/invalid',
        `future generation ${generation} cannot write current projection (current ${current})`,
      );
    }
    if (this.#generation === null) {
      this.#generation = generation;
      return { ok: true };
    }
    const verdict = generationVerdict(this.#generation, generation);
    if (verdict.ok) {
      this.#generation = generation;
      return { ok: true };
    }
    if (verdict.stale) return { ok: false, stale: true };
    throw new DeviceModelError(
      'device/invalid',
      `future generation ${generation} cannot write current projection (current ${this.#generation})`,
    );
  }

  /**
   * 记一条观测。
   *
   * @param {string} axis
   * @param {{
   *   value: string,
   *   source: string,
   *   observedAt?: number,
   *   ttlMs?: number,
   *   unavailableReason?: string | null,
   *   generation?: number,
   * }} observation
   * @returns {object} 这条轴的当前视图
   */
  observe(axis, {
    value,
    source,
    observedAt,
    ttlMs = AXIS_TTL_MS[axis],
    unavailableReason = null,
    generation = undefined,
    channelKey = undefined,
  } = {}) {
    assertAxis(axis);
    const gate = this.#gate(generation, channelKey);
    if (!gate.ok) return this.axis(axis);
    const at = observedAt === undefined ? this.#now() : assertNow(observedAt, 'observedAt');
    const ttl = assertNow(ttlMs, 'ttlMs');
    const prior = this.#entries.get(axis);
    let nextValue = assertValue(axis, value);
    let reason = cleanReason(unavailableReason);

    // 「目标未接时 CPU 必须 unknown，禁止报 halted」的结构性保证。
    if (axis === 'cpu' && (nextValue === 'running' || nextValue === 'halted')) {
      const target = this.#currentValue('target', at);
      const probe = this.#currentValue('probe', at);
      if (target.value !== 'reachable') {
        nextValue = 'unknown';
        reason = target.value === 'absent' ? 'target-absent' : 'target-unknown';
      } else if (probe.value !== 'available') {
        nextValue = 'unknown';
        reason = probe.value === 'absent' ? 'probe-absent' : 'probe-unknown';
      }
    }
    if (nextValue === 'unknown' && reason === null) reason = 'unavailable';

    const entry = Object.freeze({
      value: nextValue,
      source: cleanSource(source),
      observedAt: at,
      ttlMs: ttl,
      validUntil: at + ttl,
      unavailableReason: nextValue === 'unknown' ? reason : null,
      // 新的「不知道」不抹掉上一次已知观测；新的已知观测清空旧值（它已成为当前值）。
      lastObservation: nextValue === 'unknown' ? lastObservationOf(prior) : null,
    });
    this.#entries.set(axis, entry);
    return axisView(entry);
  }

  /** 当前值（含 TTL 判定）。 */
  axis(axis, { now } = {}) {
    assertAxis(axis);
    const at = now === undefined ? this.#now() : assertNow(now, 'now');
    const entry = this.#entries.get(axis);
    if (entry === undefined) {
      return axisView({
        value: 'unknown',
        source: 'host:unobserved',
        observedAt: at,
        ttlMs: 0,
        validUntil: at,
        unavailableReason: 'not-observed',
        lastObservation: null,
      });
    }
    if (entry.value !== 'unknown' && at > entry.validUntil) {
      return axisView({
        value: 'unknown',
        source: 'host:ttl',
        observedAt: at,
        ttlMs: 0,
        validUntil: at,
        unavailableReason: 'stale',
        lastObservation: observationSummary(entry),
      });
    }
    return axisView(entry);
  }

  #currentValue(axis, at) {
    const view = this.axis(axis, { now: at });
    return { value: view.value, reason: view.unavailableReason };
  }

  /** 六条轴的当前快照。 */
  snapshot({ now } = {}) {
    const at = now === undefined ? this.#now() : assertNow(now, 'now');
    const axes = {};
    for (const axis of OBSERVATION_AXES) axes[axis] = this.axis(axis, { now: at });
    return Object.freeze({ axes: Object.freeze(axes), capturedAt: at });
  }

  /**
   * 让一条轴的实时值立即失效，保留最后一次带时间的已知观测。
   * @param {string} axis
   * @param {{ at?: number, reason?: string }} [options]
   */
  invalidate(axis, { at, reason = 'invalidated', generation = undefined, channelKey = undefined } = {}) {
    assertAxis(axis);
    const gate = this.#gate(generation, channelKey);
    if (!gate.ok) return this.axis(axis, at === undefined ? {} : { now: at });
    const moment = at === undefined ? this.#now() : assertNow(at, 'at');
    const prior = this.#entries.get(axis);
    const entry = Object.freeze({
      value: 'unknown',
      source: 'host:invalidate',
      observedAt: moment,
      ttlMs: 0,
      validUntil: moment,
      unavailableReason: cleanReason(reason) ?? 'invalidated',
      lastObservation: lastObservationOf(prior),
    });
    this.#entries.set(axis, entry);
    return axisView(entry);
  }

  /**
   * 断连：六条轴的实时值全部失效（不用上次连接的状态冒充实时读数），
   * 每条轴保留 `lastObservation`。
   *
   * @param {{ at?: number, reason?: string }} [options]
   * @returns {{ axes: object, capturedAt: number }}
   */
  disconnect({ at, reason = 'disconnected', generation = undefined, channelKey = undefined } = {}) {
    const gate = this.#gate(generation, channelKey);
    const moment = at === undefined ? this.#now() : assertNow(at, 'at');
    if (!gate.ok) return this.snapshot({ now: moment });
    for (const axis of OBSERVATION_AXES) {
      const prior = this.#entries.get(axis);
      this.#entries.set(axis, Object.freeze({
        value: 'unknown',
        source: 'host:disconnect',
        observedAt: moment,
        ttlMs: 0,
        validUntil: moment,
        unavailableReason: reason,
        lastObservation: lastObservationOf(prior),
      }));
    }
    return this.snapshot({ now: moment });
  }
}
