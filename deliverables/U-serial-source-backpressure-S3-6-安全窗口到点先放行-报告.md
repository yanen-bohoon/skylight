# U-serial-source-backpressure S3-6：安全窗口到点「先放行、再告警」报告（评审返工第 1 轮）

- 对应问题：源头回压卡（`U-serial-source-backpressure`）评审定点确认第 6 条 —— 暂停读取到安全窗口上限时「只告警、不放开」，把可恢复的闸门丢帧变成不可恢复的驱动侧丢字节。
- 本轮输入：评审结论「能收卡」，返工 3 处文档订正（README 秒数 / 921600 与 115200 改成区间 / 补 5 Mbaud 档）+ 补 1 条用例（100 ms 放行的「resume 后驱动已排空」假设）。
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`（当前分支，未新建分支/工作区）；基线 `70933b5` 副本：`.p2verify/base70933b5/tree`。环境：Windows / Node v24.15.0。
- 结论：三处文档订正已改并逐个复核了「68 KiB ÷ (baud/10)」推出来的所有秒数；新用例把评审指出的未覆盖假设做成了一个**红过的洞**——「排不空」时旧计数确实会重新少报（实测只报 1 478 B，真实丢 115 852 B，差 78 倍），所以本轮把计数改成「区间到达量 − 读走量 − 起点余量」，新用例绿、把计数改回去必红。`npm test` 924 例 921 绿 3 红（同一组环境伪影）、`client.js` bytesIdentical。

---

## 1. 本轮的代码改动（只有一处：丢字节的记账口径）

上一轮的「到点先放行一个 100 ms 窗口 + 分批」不变；这轮只补评审指出的假设缺口。

### 1.1 缺口是什么

100 ms 放行之所以能「只记迟到量」，隐含假设是 **resume 之后驱动排空了**（下一段暂停开始时驱动可以重新吸收一整个容量）。若排不空（resume 了但传输层一直不交货），下一段暂停开始时驱动还是满的，按「迟到 ms × 码率」算就会把整段暂停的到达量漏掉——**重新少报**。

### 1.2 改法

| 文件 | 改动 | 行 |
| --- | --- | --- |
| `host/read-backpressure.js` | 新增 `#releaseInterval`（自动放行那一刻的时刻 + 原始字节读数）；`#resumeNow` 里非 `safe-window` 的恢复一律清掉它；`detach()` 也清 | 98 / 164 / 234 |
| `host/read-backpressure.js` | `#armOverflowTimer` 不再只给「超出窗口多少 ms」，而是给三个原始量：`intervalMs`（从上次自动放行算起的区间）、`intervalReadBytes`（区间内真读走的原始字节）、`freeCapacityBytes`（起点余量：上一段是自动放行时驱动是满的 ⇒ 0；否则 ⇒ 整个 68 KiB） | 276-330 |
| `host/read-backpressure.js` | `#releaseAtSafeWindow` 在 **`resume()` 之前**钉住起点（时刻 + 读数）：恢复可能同步交货，那批字节属于「放行之后读走的」，要能抵消 | 332-350 |
| `host/serial-session.js` | `#reportReadOverflow`：`丢弃 = max(0, 到达量 − 读走量 − 起点余量)`；帧上带 `intervalMs` / `arrivedBytes` / `readBytes` / `freeCapacityBytes`，文案把这三个量摊开 | 1121-1164 |

为什么公式是这样：区间起点若是自动放行那一刻，驱动当时是满的（容量已用光），所以这一段「到达 − 读走」就是净溢出；排不空时 `读走 = 0`、`起点余量 = 0`，整段到达量都算丢。区间起点若是这段暂停（消费者刚按住、驱动已排空），则起点余量是整个吸收容量——这就是正常放行时「只丢迟到那几毫秒」的来源。一条公式覆盖两种起点，不需要两套分支。

## 2. 三处文档订正

### 2.1 必改 1：README 的秒数（1.9 s → 0.70 s），并把同一基数推出来的数全部重算

改前（README:325 片段）：

```
写队列 256 KiB 越线会按住串口读，能吸收的字节上限由 host/read-backpressure.js 的 68 KiB 驱动缓冲决定。1 Mbaud 下磁盘卡顿超过约 1.9 秒就会撞到安全窗口上限；到点会**先放行一个窗口再告警**……
```

改后：

```
……能吸收的字节上限由 host/read-backpressure.js 的 68 KiB 驱动缓冲决定，即**安全窗口 = 68 KiB ÷ 码率（baud/10）**：1 Mbaud 约 **0.70 秒**、921600 约 0.76 秒、115200 约 6.04 秒；把写队列攒满 256 KiB 的时间也算进去，1 Mbaud 下磁盘卡顿约 3.3 秒才会撞到安全窗口上限。到点会**先放行一个窗口再告警**……注意 100 ms 放行只是把「无限期按住」换成「分批让路」，消费者一直不读时发送缓冲照样会涨：5 Mbaud 约 17.7 秒、921600 约 93 秒、115200 约 12 分钟顶到 8 MiB 兜底闸门（此后丢的是**已记账的帧**，不是设备侧字节）。
```

同一个基数（`C = 68 KiB = 69 632 B`、`码率 = baud/10`）推出来的数逐个核过：

| 推出来的量 | 算式 | 结果 | 原文是否要改 |
| --- | --- | --- | --- |
| 安全窗口 @115200 | 69 632 ÷ 11 520 | **6 044 ms** | 对（上一轮报告 6 044 ms） |
| 安全窗口 @921600 | 69 632 ÷ 92 160 | **756 ms** | 对（756 ms） |
| 安全窗口 @1 Mbaud | 69 632 ÷ 100 000 | **0.696 s → 0.70 s** | **错（原写 1.9 s，差 2.7 倍），已改** |
| 安全窗口 @5 Mbaud | 69 632 ÷ 500 000 | **139 ms** | 对（139 ms） |
| 一个放行窗口的新字节 @921600 | 92 160 × 0.1 s | 9 216 B | 对 |
| 一个放行窗口的新字节 @5 Mbaud | 500 000 × 0.1 s | 50 000 B | 对（50 KB < 68 KiB，所以「批不会越放越大」） |
| 写队列攒满 256 KiB @1 Mbaud | 262 144 ÷ 100 000 | 2.62 s | 新增（原句把「攒队列」和「安全窗口」混成了一个数） |
| 1 Mbaud 从卡顿到撞上限 | 2.62 + 0.70 | **3.32 s → 约 3.3 秒** | 新增 |
| 顶到 8 MiB 的时间 @115200 | 8 MiB ÷ 68 KiB = 120.5 批 × (6.044+0.1) s | 740 s ≈ **12.3 min** | 评审推算 12.1 min，同一量级 |
| 顶到 8 MiB 的时间 @921600 | 120.5 × 0.856 s | 103 s（按**串口字节**） | 评审实测 93.4 s、本轮实测 56.7 s（见 §3.3：缓冲里是**帧字节**，JSON 开销 1.4~1.6 倍，所以实测更早顶到） |
| 顶到 8 MiB 的时间 @5 Mbaud | 120.5 × 0.239 s | 28.8 s（按串口字节） | 评审实测 17.7 s、本轮实测 10.8 s（同上） |

上一轮报告里出现过、这轮复核后仍然成立的：`921600 → 756 ms`、`115200 → 6 044 ms`、`5 Mbaud → 139 ms`、「每批 50 KB < 68 KiB」、「8 MiB 余量够 11 分钟（115200）/ 92 s（921600，按串口字节、从 1 MiB 水位起算）」。**唯一算错的是 1.9 s**。

### 2.2 必改 2：921600 / 115200 的改后数字改成区间

改前（上一轮报告）：`921600 档 2 795 B`、`115200 档 0 B`——单点、不可复现。

改后（区间 + 抖动来源）：

| 档位 / 停摆 | 改后驱动侧丢字节（评审 3 次复跑） | 改后驱动侧丢字节（本轮 3 次复跑） | 合并区间 |
| --- | --- | --- | --- |
| 921600，停 3 s | 3 400 / 1 373 / 1 464 B | 1 741 / 2 295 / 1 782 B | **约 1.4 – 3.4 KB** |
| 115200，停 10 s | 0 / 0 / 40 B | 0 / 0 / 0 B | **0 – 40 B** |

区间来源不是逻辑差异：每次到达安全窗口上限，定时器实际迟到 6~15 ms（Windows 定时器粒度 ~15.6 ms），迟到多少就多丢多少（`码率 × 迟到`）——921600 下一毫秒 92 B，所以 6~15 ms 就是 0.6~1.4 KB/批，三次复跑的差全在这个抖动里；115200 下一毫秒 11.5 B，10 ms 迟到才 115 B，模型里常常连一个灌包粒度都不到，所以是 0，偶发 40 B。原始 JSON 见 `bench-921600-after-r{1,2,3}.json`、`bench-115200-after-r{1,2,3}.json`。

### 2.3 必改 3：补 5 Mbaud 档（并写成明确的风险段落，见 §8）

上一轮漏了这一档。补上 —— 100 ms 放行**在任何波特率下都不足以长期顶住**消费者一直不读：

| 档位 | 100 ms 放行下顶到 8 MiB 兜底闸门 | 依据 |
| --- | --- | --- |
| 5 Mbaud | 评审实测 **≈17.7 s**；本轮复测 **10.8 s**（43 批） | `bench-8mib-5000000.json` |
| 921600 | 评审实测 **≈93.4 s**；本轮复测 **56.7 s**（65 批） | `bench-8mib-921600.json` |
| 115200 | 推算 **≈12.1 min**（评审）/ 12.3 min（按 8 MiB ÷ 68 KiB × 6.14 s 复核；本轮未跑，12 分钟级） | 算式见 §2.1 |

两个「实测」对不上的原因：进发送缓冲的是**帧字节**（每行 82 B 串口字节 ≈ 117 B 帧字节，JSON 1.4~1.6 倍），帧越大越快顶到；另外每批的定时器迟到会让一段周期变长。两套模型都落在「5 Mbaud 十几秒 / 921600 一分钟级 / 115200 十几分钟」这个量级，结论一致：**8 MiB 兜底闸门在高码率长停摆下是分钟级以内的事，不是「几乎不会发生」**。

## 3. 量化：两档（含改前对照）

模型与依据：驱动 RX 缓冲容量 `PAUSED_READ_CAPACITY_BYTES = 68 KiB = 69 632 B`（Windows 串口默认 4 KiB + `SerialPort` Duplex 默认 64 KiB `highWaterMark`）；8N1 每字节 10 bit ⇒ 码率 = baud/10；安全窗口 = 容量 ÷ 码率（921600 → 756 ms、115200 → 6 044 ms）。设备按**真实经过时间 × 码率**发字节（Windows 定时器粒度会把 10 ms 拉成 ~15 ms，按 tick 数发会低估码率）；暂停期间驱动收不下的字节当场丢、补不回、没有计数 ⇒ 下表是**下界**。

| 档位 / 停摆 | 改前（70933b5：只告警不放开） | 改后（先放行 + 分批） | 改前算式 |
| --- | --- | --- | --- |
| 921600，停 3 s | **206 110 B**（≈2 576 行 @80 B，丢满 2.24 s） | 约 **1.4 – 3.4 KB**（迟到抖动） | 92 160 × (3000 − 756) / 1000 = 206 807 |
| 115200，停 10 s | **45 556 B**（≈569 行，丢满 3.96 s） | **0 – 40 B** | 11 520 × (10000 − 6044) / 1000 = 45 581 |

改前实测比算式小 697 B / 25 B 是「最后一批刚好塞进容量」的对齐误差，方向正确。

**改前的告警还少报 2~3 个数量级**（同一份输出）：921600 档真丢 206 KB、帧里写「约 9 行」；115200 档真丢 45.6 KB、帧里写「约 1 行」——因为旧代码只在到点那一刻按「超出窗口的几毫秒」算，之后每 30 s 才补一次，而 30 s 远大于整个停摆。

复跑（`--tree` 指到基线副本就是「改前」）：

```bash
node scripts/bench-safe-window-release.mjs --baud 921600 --stall-ms 3000
node scripts/bench-safe-window-release.mjs --baud 115200 --stall-ms 10000
node scripts/bench-safe-window-release.mjs --baud 921600 --stall-ms 3000 --tree .p2verify/base70933b5/tree
node scripts/bench-safe-window-release.mjs --baud 115200 --stall-ms 10000 --tree .p2verify/base70933b5/tree
node deliverables/evidence/bench-8mib-gate.mjs --baud 5000000
node deliverables/evidence/bench-8mib-gate.mjs --baud 921600
```

## 4. 告警文本（改后，原文）

正常放行（驱动排空了）——921600 档第一段暂停：

```
读取已暂停 759ms，达到驱动缓冲能吸收的安全窗口上限 756ms；已先放行读取 100ms 再发本条告警，此后按「安全窗口 + 100ms 放行」分批放行、不再无限期按住读取；自上次放行起 759ms 内到达约 69949 B、读走 0 B、起点余量 69632 B，约 4 行已在设备/驱动侧丢弃（估算基准 92160 B/s、实测平均行长 80.0 B）
```

排不空（resume 后 150 ms 不交货）时，同一套文案里的三个量会变成「到达 ≈ 12 万 B、读走 0 B、起点余量 **0 B**」，估出来的就是真实丢弃量（新用例断言在 ±25% 内），不会再退回「只按迟到算」的几百字节。

帧上新增/保留的字段：`released: true`、`releasedMs: 100`、`intervalMs`、`arrivedBytes`、`readBytes`、`freeCapacityBytes`、`estimatedBytes`。0 就报 0（`count: 0`），不凑 1 行。

## 5. 用例（3 条 + 3 个变异）

1. **到点先放行再告警，驱动侧不再无限期丢字节（分批放行）**（`source-backpressure.test.mjs:867`，5 Mbaud/139 ms 窗口/真实 68 KiB 假驱动）：告警到达那一刻 `transport.paused === false`（`session.subscribe` 同步取样）、帧上 `released/releasedMs/safePauseMs` 正确、文案含「已先放行/分批放行/平均行长」、放行后又按住（`pauseCount >= 2`）、同一停摆多批（`warnings >= 2`）、驱动侧真丢 < 一个容量（旧行为 ≈530 KB）、消费者恢复后驱动被读空。
2. **921600 与 115200 两档都在安全窗口到点先放行**（`:976`，直接驱动闸门、真实窗口 756 / 6 044 ms 并行等）：两档都在窗口到点之后放行、告警时已放开、放行后又按住、两批之间隔一个安全窗口、每批新字节 < 吸收容量。
3. **放行窗口里驱动排不空时，下一段暂停的告警仍然如实（不重新少报）**（`:1071`，本轮新增，`resumeHoldMs = 150` 模拟 resume 后不交货）：
   - 第一段暂停：`freeCapacityBytes === 68 KiB`、真实丢 ≤4 KB（只有迟到量）；
   - 第二段：`freeCapacityBytes === 0`（驱动没排空）、真实丢 > 64 KB（放行窗口 + 下一段暂停）、**告警估计与真实丢的偏差 ≤ max(8 KB, 25%)**；
   - 估计必须显著大于「只按迟到算」的上界（`> max(4×迟到上界, 16 KB)`）；
   - 文案里能看到「读走 0 B」「起点余量 0 B」；
   - 区间 `intervalMs >= 200`（覆盖放行窗口 + 下一段暂停）。

   顺带把这条和上一条端到端用例的灌包都改成**按真实经过时间补量**（`paceDevice`）：瞬时灌 1 MiB 会把「实测吞吐」顶到码率的 2~3 倍，而估算的到达量就用这个实测吞吐——用例自己先把估算喂错了，就没法判断被测代码准不准。

变异（`deliverables/evidence/mutations.ps1`，两个文件都做了 SHA256 还原核对）：

| 变异 | 改法 | 结果 | 红在哪 |
| --- | --- | --- | --- |
| M0 对照 | 不改 | **绿**（3/3 本卡用例） | — |
| M1 | 删掉 `this.#releaseAtSafeWindow()`（回到只告警不放开） | **红**（3/3） | 「告警发出时读取必须已经放开（先放行、后告警）」×2、「要跑出至少两段暂停，实际 1 条」 |
| M2 | 放行窗口结束不再按回（一次全放开） | **红**（3/3） | 「停摆 1200ms 里应当发生多次到点放行，实际 1 次」「放行窗口结束后必须重新按住」「要跑出至少两段暂停，实际 1 条」 |
| M3 | 计数改回「只在到点那一刻按迟到算」：`lostBytes = 码率 × (pausedMs − safeMs)` | **红**（1/3，只红新用例） | 「告警估 **1 478 B**，假驱动真实丢 **115 852 B**（容差 28 963 B）：必须如实，不许只按迟到算」 |

M3 就是评审说的「若排不空会重新少报」的实证：同一场景下旧计数只报 1 478 B（漏掉 78 倍），新计数报 ≈1.2×10⁵ B，落在真实丢的 ±25% 内。还原后 `host/read-backpressure.js` SHA256 `C8C936933B846FF0CD15CE6890970C4709AA1F4C0D8C3C4BFFF4CE196CB614B6`、`host/serial-session.js` SHA256 `7A324B7BC0482781E2684222995EE98F56A12DB743C74DE02E3F102C4E20D761`，与变异前一致。

顺带做了评审的两条「建议」（都不动行为）：README 那句补了「旧口径只按到点那一刻算，长停摆会把丢字节少报 2~3 个数量级」；`READ_SAFE_WINDOW_RELEASE_MS` 的 jsdoc 把 100 ms 的依据限定成「Windows + serialport→Duplex 上量过（resume 到首个 data 回调个位数毫秒），跨平台未验证」，并写清要量哪个指标。

## 6. `npm test` 四类口径（工作区 vs 70933b5 副本，同顺序）

- 工作区：924 例 / 921 绿 / **3 红**（`npm-test-workspace.txt`）；基线副本：849 例 / 845 绿 / **4 红**（`npm-test-baseline.txt`）。
- 顺序一致：`源头回压` 组工作区 17 条、基线 15 条；前 12 条逐条同名同序，第 13 条是上一轮改写的那条，随后是两档新用例 + 本轮的「排不空」用例，末尾「一帧上限 / 水位纯函数」同序同绿。

| 分类 | 条数 | 明细 |
| --- | --- | --- |
| ① 工作区实质失败 | **0** | 没有一条由代码行为导致 |
| ② 基线同名失败 | **3** | `architecture.test.mjs:259`（L0 列表要读 `docs/ARCHITECTURE.md`）、`manifest.test.mjs:78`（locale `meta.detail` 目标）、`manifest.test.mjs:118`（`docs/DETAIL.md`）；工作区与基线同名同序同因，都是工作副本缺 docs/locale 目标的环境伪影 |
| ③ 无 `.git` 伪影 | **1**（基线侧） | `encoding.test.mjs:157`「每个被跟踪文本文件都被钉住」因 `git check-attr` 退出码 129 而红；工作区有 `.git`，这条是绿的 |
| ④ 新出现的时敏抖动 | **0** | 视口/渲染基准全绿：工作区「2 万行滚动 median 0.094 ms、p95 0.168 ms（一帧预算 8 ms），4 千行 median 0.087 ms、p95 0.155 ms，中位数比值 1.08（上限 1.5 倍+噪声底座）」 |

红集合与上一轮完全相同（工作区 3、基线 4），本轮新增的用例和改动没有引入任何新红。

## 7. `client.js`：无 diff

- 本轮只改 `README.md`、`host/read-backpressure.js`、`host/serial-session.js`、`test/source-backpressure.test.mjs`，`client-src/**` 零改动。
- 证据：`build-client-diff.json`（干跑 `buildClient` 不写盘：`bytesIdentical: true`、`regionsWouldChange: []`，SHA256 干跑前后同为 `5c16f826…def900`）+ `build-client-run.txt`（真跑：`client.js generated regions already up to date`，构建前后 SHA256 相同）。
- 原因：`client.js` 的生成区只内联 `CLIENT_REGIONS` 列的 `client-src/**`（外加 `host/terminal-keys.js`、`host/project-scope.js`、`host/esp-log.js`），本轮改的两个 host 文件不是构建输入。

## 8. 剩余风险（含「100 ms 放行不足以长期顶住」）

1. **100 ms 放行不是无限期的保险**：它只把「无限期按住」换成「每 `安全窗口 + 100 ms` 让路 100 ms」。消费者一直不读时，发送缓冲仍按「每批一个容量（+窗口新字节）」稳定增长：5 Mbaud 约 10.8~17.7 s、921600 约 57~93 s、115200 约 12 分钟顶到 8 MiB 兜底闸门。到那之后丢的是**已记账的帧**（`streamDroppedLines` 可见、快照可从环形缓冲重建），不是设备侧字节——这是本卡接受的次优结果，但必须写清楚：**高码率下它不是「消费者卡一小时也没事」的保证**。
2. **迟到量会随批数线性累积**：每批迟到 6~15 ms 就是一份残余丢字节。本轮 5 Mbaud 的 8 MiB 实测里，43 批累计驱动侧丢 282 110 B（≈13 ms/批的平均迟到 × 500 KB/s × 43 批）；921600 的 65 批累计 86 578 B（≈14.5 ms/批）。想要更低只能把定时器调度精度往下压，本卡不改这一点。
3. **「排不空」已不再是盲区，但只在「自动放行窗口」这条路径上记账**：消费者正常 release 之后驱动是否排空仍按「已排空」处理（起点余量 = 68 KiB）。消费者在高低水位之间来回抖、每次只放开几毫秒这种极端情况下，仍可能少报——没有实测到，但没被用例覆盖。
4. **估算基准是「暂停前实测吞吐」**：这个值会把「resume 时一次性交货的驱动积压」算进吞吐，瞬时交货会让它偏高，从而把到达量估高、把没丢的算成丢。本轮的用例因此改成按码率灌包（`paceDevice`）；真实设备上突发交货同样存在，`arrivedBytes` 在短时间内可能偏保守，文案把 `intervalMs/arrived/read/free` 都摊开就是为了让看到告警的人能复核。
5. **用户可见性**：告警文案在 `message` 里，面板只渲染「已丢弃 N 行」；放行成功时 `count` 可以是 0，界面上可能什么都看不到。本卡范围不含界面文案，要「界面上也能看到已自动放行」得单独立卡。
6. **`snapshot().pauses` 按批次计数**：一次长停摆 5 批就是 5，依赖它「一次停摆只 +1」的外部逻辑要改读 `overflows`。

## 9. 「不许动」清单核对

| 冻结项 | 是否动 |
| --- | --- |
| `lines.ndjson` / `meta.json` 格式 | 未动 |
| `logs/read` / `logs/prune` 既有字段含义 | 未动 |
| 六个日志默认值 | 未动 |
| 回压阈值（1 MiB / 256 KiB / 100 ms 轮询 / 68 KiB） | 未动 |
| pause/resume 契约（`host/stream.js` 谁在什么时候 hold/release） | 未动（本轮只动闸门内部的记账口径与 `dropped` 帧的字段） |
| `dropped` 帧既有字段（`type/count/total/cause/estimated`） | 未动，只新增字段 |

## 10. 交付物与复跑

```
deliverables/
  U-serial-source-backpressure-S3-6-安全窗口到点先放行-报告.md        ← 本文件
  evidence/
    bench-921600-{before,after,after-r1,after-r2,after-r3}.json
    bench-115200-{before,after,after-r1,after-r2,after-r3}.json       ← 两档改前/改后（本轮含 3 次复跑）
    bench-8mib-5000000.json  bench-8mib-921600.json  bench-8mib-gate.mjs  ← 5 Mbaud / 921600 顶到 8 MiB 的实测
    mutations.ps1  mutations-result.txt  mut-M{0-control,1-no-resume,2-one-shot,3-lateness-only}.txt
    npm-test-workspace.txt  npm-test-baseline.txt
    build-client-diff.json  build-client-diff.mjs  build-client-run.txt
scripts/bench-safe-window-release.mjs                                 ← 两档实测复跑脚本（上一轮新增）
```

复跑：

```bash
npm test                                    # 924 例（本轮新增 1 条：排不空）
node scripts/bench-safe-window-release.mjs --baud 921600 --stall-ms 3000        # 3 次取区间
node scripts/bench-safe-window-release.mjs --baud 115200 --stall-ms 10000
node deliverables/evidence/bench-8mib-gate.mjs --baud 5000000
node deliverables/evidence/bench-8mib-gate.mjs --baud 921600
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables/evidence/mutations.ps1
node deliverables/evidence/build-client-diff.mjs
```
