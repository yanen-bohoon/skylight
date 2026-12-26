/**
 * 丢行账本：一个口径，两个数。
 *
 * - `archived`（已归档 / 可补回）：被环形缓冲挤出，但该行**先**写进了归档文件。
 * - `dropped`（真丢 / 不可补回）：写队列溢出被拒、落盘失败、显式清空/丢行，以及
 *   任何「没进归档就被挤出」的行。
 *
 * 顺序就是口径的一半：`SerialSession.#appendLines` 先落盘、再进环，所以一批行
 * 的写盘结果可以先 `decide()` 记在它的挤出之前。归档数只在挤出时结算——还在
 * 环里的行既不算补回，也不算丢。
 *
 * 零依赖（L0）：只认行数，不认 I/O。
 */

export const DROPPED_LEDGER_ARCHIVED = 'archived';
export const DROPPED_LEDGER_LOST = 'lost';

function lineCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

export class DroppedLineLedger {
  #archived = 0;
  #dropped = 0;
  #persistLost = 0;
  // 未挤出行的归档状态，按追加顺序。相邻同类合并，长期只有几个游程。
  #runs = [];
  #evicted = 0;

  /** 可补回的行数（环形缓冲累计挤出且已归档）。 */
  get archived() {
    return this.#archived;
  }

  /** 真丢的行数。 */
  get dropped() {
    return this.#dropped;
  }

  /** 写入器上报的累计没写成行数；取地板，重复上报不重复加。 */
  get persistLost() {
    return this.#persistLost;
  }

  /**
   * 写入器对一批行的裁决（按它们进环的顺序，必须在被挤出之前调用）。
   *
   * `archived`：这一批已经收进归档写入器——挤出时把它记进「可补回」。
   * `lost`：这一批不会进归档——挤出时什么都不加（它已经被 `lose()` 或
   * `notePersistLost()` 记过账，不许在两个口径里各算一次）。
   */
  decide(kind, lines) {
    const count = lineCount(lines);
    if (count === 0) return;
    if (kind !== DROPPED_LEDGER_ARCHIVED && kind !== DROPPED_LEDGER_LOST) {
      throw new TypeError(`dropped ledger kind must be ${DROPPED_LEDGER_ARCHIVED} or ${DROPPED_LEDGER_LOST}`);
    }
    const last = this.#runs.at(-1);
    if (last !== undefined && last.kind === kind) last.lines += count;
    else this.#runs.push({ kind, lines: count });
  }

  /**
   * 环形缓冲累计挤出了多少行（`LogRingBuffer` 的累计 `droppedLines`）。
   *
   * **入参只能单调不减**：它是累计挤出量，不是本次增量。回退（例如有人把
   * `LogRingBuffer.clear()` 接到会话上）会被当成「没有新的挤出」，于是口径
   * 从此静默停在旧位置——真丢少算。要支持清空，得新增 `reset()` 并同时
   * 决定清空那一刻两个数怎么处理，不许拿一个更小的 `total` 糊过去。
   *
   * 每挤出一次就结算一次；这一行的去向只可能是「归档」或「真丢」，不会反向，
   * 也不会在两个口径里各算一次。没有任何裁决的行（没开落盘）被挤出时只能算真丢。
   */
  evict(total) {
    const target = lineCount(total);
    if (target <= this.#evicted) return;
    let remaining = target - this.#evicted;
    while (remaining > 0) {
      const run = this.#runs[0];
      if (run === undefined) {
        this.#dropped += remaining;
        remaining = 0;
        break;
      }
      const take = Math.min(run.lines, remaining);
      // 归档只在真正被挤出时才结算：还在环里的行仍是「可能补回」。
      if (run.kind === DROPPED_LEDGER_ARCHIVED) this.#archived += take;
      run.lines -= take;
      remaining -= take;
      if (run.lines === 0) this.#runs.shift();
    }
    this.#evicted = target;
  }

  /** 直接认定的真丢：写队列拒绝、显式清空等。这些行没有归档副本。 */
  lose(lines) {
    this.#dropped += lineCount(lines);
  }

  /**
   * 写入器报来的累计丢失（只含确认丢失：明确被拒或确定性失败后没写成的行）。
   *
   * 累计值只取地板：同一批发两次、或后一次比前一次小，都不许把真丢改小。
   * 队列溢出时仍可继续写盘的 accepted-pending 不在这里，恢复后不得被永久算丢。
   */
  notePersistLost(total) {
    const next = lineCount(total);
    if (next <= this.#persistLost) return;
    this.#dropped += next - this.#persistLost;
    this.#persistLost = next;
  }
}
