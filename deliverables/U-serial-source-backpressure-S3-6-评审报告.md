# U-serial-source-backpressure S3-6 评审（验收）：安全窗口到点先放行

- 评审对象：`deliverables/U-serial-source-backpressure-S3-6-安全窗口到点先放行-报告.md`
- 评审范围：`host/read-backpressure.js`、`host/serial-session.js#reportReadOverflow`、`test/source-backpressure.test.mjs`、`README.md`、`host/log-archive.js`（仅注释）
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`（HEAD `70933b5`，所有工作未提交）
- 环境：Windows / Node v24.15.0 / npm 11.12.1
- 结论：**代码行为闭环、可以收卡**；合入前有 **3 处文档必改**（都不动代码行为），另有 1 条未闭环风险评估（100 ms 放行窗口的「排空」假设没人测过）。
- 评审期间未改源码：变异注入后每次都按原文还原并核 SHA256（`E9B81CF9D0B9F976D3B1634B620ECCCEDC7FD82507F4B2E6223CB5E92F554168`，与注入前一致）。实验产物只在 `%TEMP%`，工作区未新增文件。
- 结束时 `Test-Path` 真实 `logs` 目录：`C:\Users\Administrator\.dsh\storages\io-workbench\logs` = False、工作区 `logs` = False、主目录 `logs` = False。

---

## A. 改动与顺序

### A1 到点「先放行、后告警」——闭环

源码（`host/read-backpressure.js:270-299`）：溢出定时器回调里

```js
this.#releaseAtSafeWindow();     // 先放行
try { this.#onOverflow?.({...}) } // 后告警
```

`#releaseAtSafeWindow()` → `#resumeNow('safe-window')` → 同步 `resume()`；`onOverflow` 在其后。顺序是本卡的全部语义，代码是对的。

用例断言（`test/source-backpressure.test.mjs` 新旧两条）：

- e2e：`atWarning[0].paused === false`（"告警发出时读取必须已经放开（先放行、后告警）"）
- 两档：`first.pausedAtAlert === false`（同上，按档位分别断言）

**M1 实跑**（删掉 `this.#releaseAtSafeWindow();`）：2 条都红，且红在这两条断言上：

```
AssertionError [ERR_ASSERTION]: 告警发出时读取必须已经放开（先放行、后告警）
AssertionError [ERR_ASSERTION]: 921600：告警发出时读取必须已经放开（先放行、后告警）
```

（见 §E2；`deliverables/evidence/mut-M1-no-resume.txt` 与我的复跑一致。）

### A2 分批放行、窗口后重新按住——闭环

源码：`#releaseAtSafeWindow()` 在放行后 `setTimeout(..., READ_SAFE_WINDOW_RELEASE_MS=100)`，回调里 `if (this.#holds.size === 0) return; this.#tryPause();` —— 消费者还按着就按回。

用例断言：

- e2e：`warnings.length >= 2`、`transport.pauseCount >= 2`、`transport.resumeCount >= 2`
- 两档：`paused === true && pauseCount >= 2`（2 s 内）、`alerts[1].atMs - alerts[0].atMs >= safeMs - 50`

**M2 实跑**（`if (this.#holds.size === 0) return;` 改成 `return;`，等于一次全放开）：2 条都红，红点与 M1 分开：

```
AssertionError [ERR_ASSERTION]: 停摆 1200ms 里应当发生多次「到点放行」，实际 1 次
AssertionError [ERR_ASSERTION]: 放行窗口结束后必须重新按住（分批放行，不是一次全放开）
```

另有独立探针（真 `ReadBackpressureGate`、真窗口、消费者永不读完）测到的节奏：放行→按回间隔 **107–110 ms**（见 §C），不是 0 ms 的抖动回环，也不是一次不按回。**A 闭环。**

---

## B. 两档数字复跑

我的基线与开发的不同：我用 `git archive 70933b5` 自己导出到 `%TEMP%\s36-review\base70933b5`（不是他的 `.p2verify` 副本），`node_modules` 用 junction 指向工作区。命令（工作区 = 改后；TEMP 基线 = 改前）：

```powershell
node scripts/bench-safe-window-release.mjs --baud 921600 --stall-ms 3000
node scripts/bench-safe-window-release.mjs --baud 921600 --stall-ms 3000 --tree <TEMP>\base70933b5
node scripts/bench-safe-window-release.mjs --baud 115200 --stall-ms 10000
node scripts/bench-safe-window-release.mjs --baud 115200 --stall-ms 10000 --tree <TEMP>\base70933b5
```

### B1 原始数字（我跑 vs 开发报告）

| 档位 | 改前（我跑） | 改前（开发） | 改后（我跑） | 改后（开发） |
| --- | --- | --- | --- | --- |
| 921600，停 3 s | **206,202 B** | 206,110 B | **3,400 B**（另两次 1,373 / 1,464） | 2,795 B |
| 115200，停 10 s | **45,418 B** | 45,556 B | **0 B**（另两次 0 / 40） | 0 B |
| 改前告警行数 | 3 行 | 9 行 | — | — |
| 改后告警行数 | — | — | 5 行（另两次 0 / 10） | 7 行 |

- **量级复现**：921600 约 206 KB → 1.4–3.4 KB（约 60–150 倍）；115200 约 45.4 KB → 0–40 B。方向与报告一致。
- **单点不可复现**：`2,795` 只是其中一次；我三次是 3,400 / 1,373 / 1,464。`2,795` 落在区间内，但报告把它写成唯一实测值，读者复核会对不上。**建议改写成区间**（见 §必改 2）。
- 改前告警写「3 行」而真丢 206,202 B ≈ 2,578 行，少报 **2.93 个数量级**；115200 档 3 行 vs ≈568 行，少报 **2.28 个数量级**。开发写的「约 9 行 / 约 1 行」是另一次运行的具体值，机制相同、数字随毫秒抖动。**结论「旧告警少报 2–3 个数量级」成立。**

### B2 替身口径是否诚实——是（闭环）

报告原文已写明（§3 开头与第 59 行）：

> 「驱动 RX 缓冲容量取 `PAUSED_READ_CAPACITY_BYTES = 68 KiB`…停摆时长取…」
> 「脚本驱动的是**真代码**…只有『设备』和『驱动缓冲』是替身。」

脚本注释同样写明模型与推导（`scripts/bench-safe-window-release.mjs:1-11`）。**没有**把模型数字写成真机数字；README 这一段也没有引用这两个数当实机值（只写机制与「迟到那几毫秒」）。**B2 闭环。**

唯一可挑的：报告表格标题没加「模型」二字，建议在表头写「（模型：68 KiB 容量 + baud/10 码率）」。不算误导。

### B3「旧告警少报 2–3 个数量级」写在哪——报告有，README 没有

- 报告 §3.1 有整段（含两次具体数字）。
- `README.md` 全文 grep「少报 / 只告警 / 告警」：README 只在 325 行说新行为，**没有这句旧发现**。

不阻塞（README 是功能文档，不是评审报告），但这是本卡最有价值的发现之一，**建议**在 README「高码率下的物理边界」一句里加半句「旧口径只按到点那一刻算，长停摆会少报 2–3 个数量级」。

---

## C. 抖动与刷屏（本卡最大风险）

探针：真 `ReadBackpressureGate`、真 `safeReadPauseMs`、真 `setTimeout`；替身只有「消费者永不读」，并按批把字节放进一个 `ws` 缓冲模型（批 = 放行时驱动里已蓄的 ≤68 KiB + 100 ms 新字节）。运行 30 s。

### C1 30 s「消费者一直慢」实测

| 档位 | pause | resume | 告警 | ws 缓冲 | 驱动侧真丢 | 告警→下一次按住 |
| --- | --- | --- | --- | --- | --- | --- |
| 921600 | 35 | 35 | **34** | 2.72 MiB | 24,969 B（迟到累计） | 107–110 ms |
| 115200 | 5 | 5 | **4** | 346,121 B | 341 B | 107–110 ms |
| 5 Mbaud（e2e 用的档） | 71 | 71 | **71** | 8.49 MiB（**17.7 s 就顶到 8 MiB**） | 81,976 B | 107–111 ms |

- 周期 = 安全窗口（921600：756 ms；115200：6,044 ms）+ 放行 100 ms + 迟到 4–16 ms，**不是** `pause → 放行 → 立刻又 pause` 的毫秒级抖动；`pause` 之间最少也隔一次安全窗口。
- 告警频率由周期决定：921600 约 **1.1 条/秒**、115200 约 **0.13 条/秒**、5 Mbaud 约 **2.4 条/秒**。没有无界刷屏；不加去重也不涨。每条 `dropped` 在客户端只是 `#publish({throttle:true})`（`serial-log-model.js:1335-1343`），不额外发帧、不落盘。
- 结论：**不刷屏**。但 5 Mbaud 档 71 条/30 s，若将来有人把 5 Mbaud 当真机档，体验上是「每 0.25 秒一条告警」，值得在产品层合并（非本卡必需）。

### C2 会不会把突发顶到 8 MiB——会，且报告漏了 5 Mbaud 这一档

| 档位 | 每批进入 ws 的字节 | 到 8 MiB 的实测/推算 |
| --- | --- | --- |
| 921600 | 78,848 B | **93.4 s**（实测 107 批 × 0.86 s = 93,395 ms；8,436,736 B） |
| 115200 | 70,784 B | 12.1 min（实测每批 70,784 B、周期 6.14 s，算术：118.6 批 × 6.14 s = 728 s；未真等） |
| 5 Mbaud | 119,632 B | **17.7 s**（实测 17,681 ms 顶到） |

- 30 s 场景下，921600 只到 2.72 MiB、115200 只到 0.34 MiB，**都没顶到**。
- 但报告 §9.3 只写了 921600 约 92 s、115200 约 11 min，**没写 5 Mbaud 约 17.7 s**；而 §2 又把 5 Mbaud 称作「最坏档」（指迟到字节最少），两处并读会让人以为 5 Mbaud 最安全。**这是文档必改 3。**
- 顶到 8 MiB 后走的是既有 `stream.js` 兜底：丢帧、但计入 `streamDroppedLines`，客户端可见缺口，重载可重建——「可恢复但仍丢」，与开发自报一致；本卡没改这条路径（见 D2）。

### C3 100 ms 窗口的依据

开发依据是「一次读回调毫秒级返回，100 ms 足够让传输层把驱动队列交出来」。**没有实测数据**支撑这句（没有「resume → 第一帧 data」的延迟统计）。报告 §9.2 已如实把这条列为已知边界（「若某平台一次读要 100 ms 以上…多丢一点」），所以不算隐瞒；但：

- 代码注释（`READ_SAFE_WINDOW_RELEASE_MS` 的 jsdoc）只写「毫秒级」，**没写「本机实测/未跨平台」**；
- README 完全没提这个假设。

**要求**：在 jsdoc 或 README 里把依据限定成「Windows + serialport→Duplex 上观察到的毫秒级；跨平台未验证，若读回调超过 100 ms 则每批放行不足」，并给出可测指标（`resume` 到首个 `data` 回调的毫秒数）。这条不改代码，但文档要写。**C3 部分闭环。**

---

## D. 记账是否自洽

### D1 实测帧（真 `SerialSession` + 假传输，921600）

| 场景 | count | total | `getStats().droppedLines` | message 尾句 |
| --- | --- | --- | --- | --- |
| 迟到 5 ms | 6 | 6 | 6 | 「超出上限的 5ms 内约 6 行…」（同源） |
| 迟到 9 ms | 11 | 11 | 11 | 「超出上限的 9ms 内约 11 行…」 |
| 迟到 0（把 `Date.now` 拨慢 0.4 倍造 `excessMs=0`） | **0** | **0** | **0** | 「没有可算的驱动侧丢字节（…不足 1 行）」 |

- `count`（帧）与 message 里的行数是**同一个变量**，不可能对不上。
- `total` = `#droppedLinesTotal()` = buffer + `readOverflowLines` + …；`getStats().droppedLines` 走同一函数，三处相等。
- **0 不凑 1 行**：`estimatedLines = lostBytes > 0 ? … : 0`，实测 0 分支 `count=0 / total=0 / droppedLines=0`、文案是「没有可算的…」。旧代码 `#linesForBytes` 的 `Math.max(1, …)` 不会再被空字节触发。
- 帧上 `released: true`、`releasedMs: 100` 与代码常量一致（bench 与探针都核过）。

**D1 闭环。**

### D2 8 MiB 兜底路径没被改坏——闭环

`git diff --stat -- host/stream.js` 为空；`stream.js` 的 `MAX_WS_BUFFERED_BYTES = 8 MiB` 与丢帧记账（`streamDroppedFrames/Lines`）一行未动。8 MiB 之后仍是「丢帧、计数、可见缺口」，不是新的静默路径。

### D3「溢出告警」用例语义改写：删了哪些断言、改后覆盖什么

| 旧用例（基线 70933b5） | 新用例 | 判据是否被删 |
| --- | --- | --- |
| `warningsBefore === 0`（未到点不告警） | 同义（`filter(...).length === 0`） | 保留 |
| 循环等到 `overflowBytes > 0` | 按 5 Mbaud 速率灌 1.2 s | 改写（旧行为就是靠溢出取证） |
| `overflowBytes > 0`「用例本身要造出真实溢出」 | `overflowBytes === 0`（暂停前）+ `overflowBytes < 68 KiB`（停摆后） | **反转**，正当：新语义是「到点放行所以不该成片丢」 |
| `warning.count > 0` | 不再要求 `count > 0`（可为 0） | **删除**，正当：0 是诚实值；`total >= count` 仍能抓 NaN/负数 |
| `warning.total >= warning.count` | 同义保留 | 保留 |
| `overflows >= 1` | `warnings.length >= 1` + `atWarning.length === warnings.length`；两档用例另有 `overflows === alerts.length` | 覆盖 |
| `getStats().droppedLines >= warning.count` | `accountedBytes < 2 × 容量`（sum of `estimatedBytes`） | 换了口径；`total >= count` 仍可抓「没累加进总账」 |
| （无） | `atWarning[0].paused === false`、`released/releasedMs/safePauseMs`、`pauseCount>=2`、`resumeCount>=2`、文案 `/已先放行/`、`/分批放行/`、`/平均行长/`、`pausedMs >= safeMs-1`、排空后 `holdCount===0` | 新增，比旧断言更严 |

**没有一条是为过而删的**：每条被删的旧断言都被新语义直接否定（要靠它就只能改回去），或者被等价/更强的断言接住。**D3 闭环**（附：`count` 的正数性在新用例里不再断言，若将来 `count` 变 NaN，`total >= count` 会先红，覆盖仍在）。

---

## E. 守门与回归

### E1 `npm test` 同顺序对比（四类分开）

```powershell
# 工作区
npm test                                  # 923 例
# 我自己的基线副本（git archive 70933b5 → %TEMP%，node_modules 用 junction）
git archive 70933b5 --format=tar -o base.tar; tar -xf base.tar -C <TEMP>\base70933b5
cd <TEMP>\base70933b5; npm test            # 849 例
```

| 分类 | 工作区 | 基线（我的 TEMP 副本） |
| --- | --- | --- |
| 总例数 / 绿 | 923 / 920 | 849 / 843 |
| 红 | 3 | 6 |
| ① 实质失败（本卡引入） | **0** | — |
| ② 基线同名失败 | **3** | **3**（同名同序同因） |
| ③ `.git` 伪影 | 0 | **3**（只有基线侧） |
| ④ 时敏抖动 | **0** | **0** |

- ② 三条：`docs/ARCHITECTURE.md`（`ENOENT`）、`locale meta.detail`、`docs/DETAIL.md`（`must exist`）——工作区与基线都缺这些文件，**本卡改不到、也不是本卡引入**。开发称它们「环境伪影」不够准确：它是真红，只是两边一样红；要全绿得另补文档。
- ③ 我的基线副本在仓库外、没有 `.git`，比开发的多 2 条：`.gitattributes 对产物与源码文本真实生效`、`每个被跟踪文本文件都被钉住`、`被跟踪的文本文件…存的就是 LF`。这是**副本位置**造成的，不是代码差异；开发把副本放在工作区内，所以只 1 条。口径一致。
- ④ 时敏：本轮 `viewport-bench` 输出 `2 万行 median 0.159ms / p95 0.333ms / worst 0.585ms；4000 行 median 0.119ms；中位数比值 1.33`（上限 1.5、帧预算 8 ms），**没有新抖动**；工作区与基线各跑一遍都无抖动红。
- 顺序：`源头回压` 组工作区 16 条、基线 15 条；前 12 条**逐条同名同序**，第 13 条是本次改写的那条，第 14 条是新增两档用例，其后 2 条与基线第 14/15 条同序。与开发自报一致。
- 开发自报 923/920/3 与基线 849/845/4，我的工作区数字完全对上；基线他 4 我 6，差别只在 `.git` 伪影（他 1 我 3），分类相同。

### E2 变异 M1/M2（必红、红点不同、还原核 SHA）

按原文写法自己改（不用他的脚本）：

| 变异 | 改法 | 结果 | 红在哪 |
| --- | --- | --- | --- |
| M0 对照 | 不改 | 2/2 绿 | — |
| M1 | 删 `this.#releaseAtSafeWindow();` | **0 绿 / 2 红** | e2e：「告警发出时读取必须已经放开（先放行、后告警）」；两档：「921600：告警发出时读取必须已经放开」 |
| M2 | `if (this.#holds.size === 0) return;` → `return;` | **0 绿 / 2 红** | e2e：「停摆 1200ms 里应当发生多次『到点放行』，实际 1 次」；两档：「放行窗口结束后必须重新按住」 |

- 还原后 `host/read-backpressure.js` SHA256 = `E9B81CF9D0B9F976D3B1634B620ECCCEDC7FD82507F4B2E6223CB5E92F554168`，与改前一致（改前我就先备份并核过一次）。
- 两次变异红在**不同断言**上，说明新用例不是「一条断言兜所有」。

### E3 冻结契约

| 冻结项 | 结果 |
| --- | --- |
| `lines.ndjson` / `meta.json` 格式 | 源码形状未变（`log-archive.js:22-26` 注释与 `:245` 序列化 `{t,s,x}` 一致；`meta.json` 六字段一致） |
| `logs/read` 字段 | `{ bytes, eof, badLines, nextOffsetBytes }` 形状未变（`:476-495`） |
| `logs/prune` 字段 | `scanned/deleted/keptActive/keptUnfinished/keptRetained/crashed/evicted/freedBytes/errors/days/dryRun` + 新增 `removed`（来自前卡）未变；相关测试绿（见 E4） |
| 六个日志默认值 | `DEFAULT_LOG_RETENTION_DAYS=3`、`DEFAULT_FSYNC_INTERVAL_MS=1000`、`DEFAULT_MAX_PROJECT_BYTES=2 GiB`、`DEFAULT_COMPRESS_ON_CLOSE=true`、`DEFAULT_PRUNE_INTERVAL_MS=3600000`、`DEFAULT_DRAIN_TIMEOUT_MS=5000`，与 README 表一致 |
| 回压阈值 | 1 MiB / 256 KiB / 100 ms / 68 KiB 一字未动（`read-backpressure.js:19-31`） |
| `client.js` | 干跑构建 `bytesIdentical: true`、`regionsWouldChange: []`、改前改后 SHA `5c16f826…def900`；构建输入表里没有 `host/read-backpressure.js` / `host/serial-session.js` |

**归因限制（必须写进验收记录）**：整个工作树是 `70933b5` 之上的未提交改动，`host/log-archive.js` 等文件还是 untracked，所以「本卡只改了哪些行」无法用 `git diff` 独立证明；我能证明的是「当前冻结契约的形状与常量没变、相关测试全绿」。建议下一张卡起每卡一提交，否则每次评审都要为归因付成本。

### E4 item 26/27/28/29 没被改坏

工作区全绿的相关用例（摘录）：

- item 26：`落盘不依赖界面：一行不订阅也把 10 万行写全，droppedLines 为 0`（509 ms）
- item 27：`保留期四场景`、`保留期：dryRun 只报不删…`、`prune 优先序：同时命中保留期与容量顺序时记 retention`、`prune 优先序：容量只在存活…`、`item27 界面 · 跨刷新…`、`item27 · 驻留双闸门默认值`、`item27 · 释放顺序`
- item 28/29：`视口只画尾部一屏 + overscan`、`2 万行连续滚动 3 秒…`、`缓冲满 + 上滚 + 洪水：裁行补偿…`、`clear() 复位视口`、`视口高度靠 ResizeObserver`

全部 ✔，无一条新增红。**E4 闭环。**

---

## 必改（合入前，3 处都不动代码行为）

1. **README:325「1 Mbaud 下…约 1.9 秒」算不对。** 68 KiB ÷（1,000,000/10 B/s）= 69,632 ÷ 100,000 = **0.70 s**；报告与代码都按 0.70 量级。1.9 s 没有算式能得出（`(256+68) KiB` 是 3.3 s）。要么改成 0.70 s，要么写清 1.9 s 的来源（若指「从攒满写队列高水位开始」应写 3.3 s）。这句出现在 README，会被下一班人当依据。
2. **报告 §3 用单点当结论。** 921600 改后我三次是 3,400 / 1,373 / 1,464 B，开发的 2,795 B 也在同一分布里；应写「1.4–3.4 KB，取决于定时器迟到 4–16 ms」，并把「迟到量占残余全部」写清。否则「206,110 → 2,795」看起来可精确复现，实际不可。
3. **报告 §9.3 缺 5 Mbaud 一档。** 实测 5 Mbaud 在 **17.7 s** 顶到 8 MiB（921600 约 93 s、115200 约 12 min）。§2 又把 5 Mbaud 称「最坏档」，两处并读会以为 5 Mbaud 最安全。必须补一行「5 Mbaud 约 17.7 s 顶到 8 MiB」。

## 建议（不阻塞）

- README 补「旧告警少报 2–3 个数量级」半句（B3）。
- `READ_SAFE_WINDOW_RELEASE_MS` 的 jsdoc 补「本机实测毫秒级读回调；未跨平台」，并给可测指标（resume→首个 data 的毫秒数）。
- 报告表格标题加「模型」字样；`bench` 的 `alerts` 段偶发空数组（我一次 921600 改后跑出 `alerts=0`），建议脚本输出稳定后再把「告警帧」当交付证据。
- 长停摆告警按批发出：115200 一小时约 585 条。UI 现在不渲染 message，所以只是 WS 上多；若将来渲染，建议按 cause 节流。

## 未闭环 / 剩余风险

1. **100 ms 放行的「排空」假设没有用例覆盖（最值得盯的一条）。** `#reportReadOverflow` 只按 `excessMs`（计时器迟到）算丢字节；如果 `resume` 之后驱动没有在 100 ms 内被读空，下一段暂停**从满缓冲开始**，整段暂停都在丢，而告警仍只报「迟到几毫秒」→ 回到旧问题的「少报」。现有平台没观察到（我的 30 s 探针里每批都能排空），但这是逻辑上的空白：**需要一个「resume 后 150 ms 不交货」的替身用例**，断言此时要么 `bytesRead` 进账、要么告警改口径。
2. 5 Mbaud 17.7 s 顶到 8 MiB；真机若 >4 Mbaud，这个时间比报告的数字短一个量级。
3. 时敏：新 e2e 在 5 Mbaud 下 `overflowBytes < 68 KiB` 只有约 2 倍余量（实测 16–30 KB），两档用例固定 6.4 s。都已在 npm test 里过，但忙机器上是最先抖的两条。
4. 归因：整树未提交，冻结项只能证明「现在没被改」、不能证明「本卡没改」。
5. `snapshot().pauses` 语义变成「按批计数」（报告 §9.6 已写），任何依赖「一次停摆 +1」的外部逻辑要改读 `overflows`；本仓没这种逻辑（全绿验证）。
6. 100 ms 窗口本身是拍的（有推理、无测量）；跨平台未验证。

---

## 收卡结论

**能收卡。** 理由：

- A 顺序与分批放行在源码与用例里都钉住了，且 M1/M2 分别红在不同断言上；
- B 两档量级复现（206 KB→1.4–3.4 KB；45.4 KB→0–40 B），替身口径在报告里写清了，没有把模型数字冒充真机；
- C 30 s 持续慢消费者实测 **35/5/71 次 pause-resume、34/4/71 条告警**，没有毫秒级抖动，30 s 内 921600/115200 都没顶到 8 MiB；
- D 告警帧 `count == total == droppedLines`，0 不凑数，旧断言没有被「为过而删」；
- E 工作区 923 例 920 绿 3 红（本卡新增红 0）、基线同名 3 红、时敏 0，变异必红且还原 SHA 一致，client 构建无 diff，item 26/27/28/29 全绿。

附加条件：合入前把 **§必改 3 条**改掉（README 的 1.9 s、报告的两档区间、5 Mbaud 的 17.7 s）；把 **未闭环 1**（resume 未排空时的记账）作为下一张卡或本卡的追加用例。

---

## 附录：本次评审的原始输出位置（平台临时目录，会被清理）

`%TEMP%\dsh-zaZJKu\s36-review\`：

- `npm-test-workspace.txt`（923 例）、`npm-test-baseline.txt`（849 例）
- `bench\bench-{921600,115200}-{before,after}.json`（我的基线副本跑出来的四份）
- `jitter-921600-30s.txt`、`jitter-115200-30s.txt`、`jitter-5M-30s.txt`、`jitter-921600-fallback.txt`
- `ledger.txt`（count/total/droppedLines + 0 分支）
- `mut-M0.txt`、`mut-M1.txt`、`mut-M2.txt`、`read-backpressure.orig.js`（注入前原文，SHA 与还原一致）
- `build-client-diff.txt`
- `base70933b5\`（`git archive 70933b5` 自建基线，非开发副本）
