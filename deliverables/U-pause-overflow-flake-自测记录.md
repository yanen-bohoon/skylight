# 自测记录 · U-暂停溢出用例边界抖动（item 44）

- 起点：`main` @ `c8c248c`，worktree 分支 `flake-fix`
- 性质：**只改测试**。`host/` 下一行未动（`git diff` 只有 `test/dropped-ledger.test.mjs`）
- 结论：旧断言测的是「setTimeout 晚 0.1 ms 还是 0.9 ms」，实测 100 次有 23 次算出 0；改成等「跨过放行窗的第二段」再断言，该段到达量 ≈123500 B 对 69632 B 容量，溢出是确定事件。单文件连跑 20 次全绿、8 路 CPU 负载下再跑 10 次全绿、全量 `npm test` 969 例全绿。

---

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 改前能复现抖动 | 旧用例原样连跑 + 机制探针（与用例同款 5 ms 轮询） | ✅ 复现 | 旧用例第 6 次跑失败于 `dropped-ledger.test.mjs:278`（`false !== true`）；探针 100 次中 **23 次**首段算出 0 行（见第二节） |
| 2 | 让「暂停溢出」真的发生，且有明确余量 | 等第二段（放行窗之后的那一段） | ✅ | 该段 `intervalMs` 247–250 ms > `safePauseMs` 139 ms、`freeCapacityBytes` 0、`arrivedBytes` 123500–125000 B |
| 3 | 断言含义不弱化：溢出字节只进真丢、归档不涨 | 保留原三条断言并补齐「帧之和 ＝ 会话总账」 | ✅ | `archivedLines` 恒 0；`droppedLines` ＝ 各告警帧 `count` 之和且 > 0 |
| 4 | 断言仍抓得住真回归 | 变异检查：把溢出临时记成「归档」 | ✅ 抓到 | 用例在第 293 行失败：`archivedLines` actual 1650 / expected 0（改完立即还原，`git status` 只剩测试文件） |
| 5 | 该文件连跑 20 次全绿 | `for 1..20: node --test --test-isolation=none test/dropped-ledger.test.mjs` | ✅ 20/20 | 见第四节 |
| 6 | 全量 `npm test` 全绿 | `npm test` | ✅ 969 例全过 | `tests 969 / pass 969 / fail 0`，95.1 s |
| 7 | 不动生产逻辑、不顺手改别的用例 | `git diff` / `git status` | ✅ | 只 `test/dropped-ledger.test.mjs` +24 −7；`host/`、其它 `test/*.mjs` 全干净 |

---

## 二、复现记录（改前）

### 2.1 旧用例实跑

```
$ node --test --test-isolation=none "test/dropped-ledger.test.mjs"   # 第 6 次
  false !== true
      at TestContext.<anonymous> (file:///.../test/dropped-ledger.test.mjs:278:10)
  actual: false
  expected: true
```

同一条命令连跑 16 次失败 1 次（空闲机器），概率低但确实存在；这台机器上空闲时比带负载时更容易中招，因为 `setTimeout` 越准越容易正好落在 139 ms。

### 2.2 机制探针（证明失败根因是边界，不是别的）

与旧用例同款 5 ms 轮询，5 Mbaud、容量 69632 B、安全窗 139 ms，取**第一条** `read-paused-overflow` 帧，跑 100 次：

| 项 | 结果 |
|---|---|
| 首段 `count === 0`（旧断言必失败） | **23 / 100** |
| `intervalMs` 最小 / p10 / p50 | 139 / 139 / 141 ms |
| 算出 0 的那 23 次长什么样 | `{ pausedMs: 139, arrivedBytes: 69500, readBytes: 0, freeCapacityBytes: 69632, estimatedBytes: 0 }` |

`69500 B < 69632 B`：**刚好到窗口就是还没溢出，生产公式算 0 是正确的**（冻结结论 1）。旧用例把这个「正确行为」当成失败信号，所以它测的其实是调度抖动：`arrived = 500 B/ms × pausedMs`，要越过容量需要 `pausedMs > 139.264 ms`，余量只有 0.264 ms（≈132 B）。

### 2.3 第二段（改后断言对象）的真实数字

改后用同一探针取「起点余量 0」的那一段，三次采样：

| intervalMs | safePauseMs | freeCapacityBytes | arrivedBytes | estimatedBytes | count | archivedLines |
|---|---|---|---|---|---|---|
| 247 | 139 | 0 | 123500 | 123500 | 1544 | 0 |
| 248 | 139 | 0 | 124000 | 124000 | 1550 | 0 |
| 250 | 139 | 0 | 125000 | 125000 | 1563 | 0 |

到达量比容量多 54 KB 以上，溢出是**确定发生**的，毫秒级抖动不影响结论。

---

## 三、改法

1. 继续 `holdReading('slow-consumer')` 让消费者真的停摆。安全窗到点后闸门会「先放行 100 ms 再按回」，所以停摆持续下去必然走到第二段：`#releaseInterval` 在、`freeCapacityBytes` 为 0，区间从放行那一刻起算（≈250 ms）而起点余量为 0 ⇒ 到达量远过容量。
2. `waitFor` 等到「`freeCapacityBytes === 0` 的溢出帧」，用它做断言对象，并补两条把「确定性」钉死的断言：
   - `intervalMs > safePauseMs`（这一段跨过整个安全窗，不是边界）；
   - `estimatedBytes === max(0, arrivedBytes − readBytes − freeCapacityBytes)` 且 > 0（生产口径原样成立）。
3. 「同一个数」那条断言从「等于本条帧的 `total`」改成「等于所有告警帧 `count` 之和」——首段仍可能合法地算出 0，累计口径不受首段取值影响，且依然证明**不重不漏**。
4. 归档断言一条未删：`health.archivedLines === 0`、`warning.archivedLines === 0`、`health.droppedLines > 0`。
5. 为什么不再用「恰好顶到窗口」写进了用例注释（给下一个人看），并写明实测 23/100。
6. **用例标题保持原样**（`deliverables/U-open-vocabulary-自测记录.md` 引用过这个名字），避免历史记录指向失效。

变异检查（临时把 `this.#ledger.lose(estimatedLines)` 换成 `decide('archived')+evict()`，跑完立即还原）：

```
test at test\dropped-ledger.test.mjs:259
  actual: 1650
  expected: 0          ← archivedLines，用例当场抓到「把真丢记成归档」
```

---

## 四、稳定性验证

| 场景 | 次数 | 结果 |
|---|---|---|
| 单文件空闲连跑 | 20 | 20 通过 / 0 失败 |
| 单文件 + 8 个 CPU 满载进程 | 10 | 10 通过 / 0 失败 |

---

## 五、全量结果

```
$ npm test
ℹ tests 969
ℹ pass 969
ℹ fail 0
ℹ duration_ms 95075.3
```

---

## 六、涉及文件清单

| 类型 | 文件 | 说明 |
|---|---|---|
| 修改 | `test/dropped-ledger.test.mjs` | 只改「暂停溢出」这一例（+24 −7），其余 9 例一行未动 |
| 新增 | `deliverables/U-pause-overflow-flake-自测记录.md` | 本文件 |
| 未动 | `host/serial-session.js`、`host/read-backpressure.js`、`host/dropped-ledger.js` | 生产估算公式与账本口径保持冻结 |

---

## 七、未覆盖项 / 遗留问题

1. 生产公式未改，按冻结结论 1「刚好到窗口 ＝ 还没溢出」继续保持。若以后要测边界本身（`arrived == capacity` ⇒ 0 行），应单独写一条注入时钟的确定性用例，不要用真实 `setTimeout`。
2. 第二段的「起点余量 0」在真实串口上取决于 resume 后驱动是否排空；本用例的假传输层在放行窗里不交货，所以稳定走到这条路径。真实硬件「排不空」的那条假设由 `test/source-backpressure.test.mjs` 的「放行窗口里驱动排不空」用例把守，本次未触碰。
3. 同文件里「暂停中关闭」那例（`sleep(20)`）依赖真实墙钟但余量充足（窗口 139 ms），本次未观察到抖动，按「不顺手改其它用例」保留。
