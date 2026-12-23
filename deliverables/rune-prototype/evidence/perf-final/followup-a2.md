# 专家意见跟进（一-A）：A2 现有记录核对 + 一次固定输入对照

- 对象：基线 `8aabe77`（P2 返工前）vs 返工合并树 `8513788`（本轮 exe 取 `07cad26` 的 `deliverables/rune-prototype/app`；`git diff 8513788 07cad26 -- deliverables/rune-prototype/app` 为空，`07cad26` 仅新增 `evidence/perf-final/package-install.md`）。
- 范围：仅本报告 + `followup-a2-logs/` 小文本摘录（另在 `perf-final/README.md` 加一行索引）。**未改任何产品/测试/脚本/配置**；对照用的埋点、固定输入 fake Host、场景副本与构建均在仓外临时目录 `D:\rune-followup-a2\`，构建目标 `D:\rune-target-followup-base` / `D:\rune-target-followup-after`（未覆盖 `D:\rune-target`）。
- 环境：同一台机器，WSL2 Linux 6.18.40.1-microsoft-standard-WSL2，Node v24.15.0，Windows `cargo 1.100.1`（`--offline`），Rust **debug** 构建；headless 离屏 `--tree` 路径（forced draw，gpu init 0.0 ms），**不是真实窗口/真机性能结论**。
- **总结论**：
  1. **现有 x400 记录不足**：缺少发送计数/时间戳/真实发送速率、等量输入、输入结束后的最终指标、最后一行追赶时间、其他栏逐动作完成/延迟证据（详见 §1）。
  2. **固定输入对照判定：非阻塞（仅强制重绘/测试反馈放大）**。同量 8117 行交付（8000 洪泛 + 快照 42 + tick 75）下，基线追赶 **11.67s**、新版本 **1.31s**（倒序重复 **11.04s / 1.56s**）；基线 EventHub 峰值积压 **2920 行**，新版本 **403 行**（hub 实测峰值 0–4 行）；双方 `queue_drops=0/0`、无持续积压增长、12 个副栏/搜索/滚动动作均执行完成（详见 §2–§3）。没有发现需要本轮修改产品的阻塞项。

---

## 1. A2 现有记录核对（事实审计）

依据：`deliverables/rune-prototype/evidence/perf-p2/README.md:118-126,188`、`evidence/perf-p2/runtime-host-x400-{base,after}.log`、`evidence/perf-p2/runtime-summary.txt:13`、`evidence/perf-p2/scenarios/dual-flood.json`、`scripts/b2-fake-host.mjs:270-306`、`deliverables/rune-prototype/app/src/main.rs:2001-2075,2197-2204,2225-2290`（HEAD 行号）。

| # | 核对项 | 现有记录事实 | 结论 |
|---|---|---|---|
| 1 | 实际输入行数 | fake Host 用 **墙钟** `setInterval(..., floodEvery)`，每 tick `pushLog` 20 行（`b2-fake-host.mjs:293-306`；`--flood-session B --flood-lines 20 --flood-every-ms 50`，标称 400 行/s）。**不按帧步进、无 N 上限、无停止条件、无发送计数/时间戳**；在进程存活期间持续发送，`logs` 数组无界累积，客户端订阅时由 snapshot 下发已累积行（app 侧 snapshot 裁剪 >2000 行，实际首帧 P1 `lines=102`≈42 启动行+60 洪泛行，说明订阅前已灌入约 150ms）。<br>日志中的 `P1_METRICS lines=` 是 **app 已应用行数**（`lines_applied`，`main.rs:2001-2075` 记账、`:2228` 打印），**不是发送行数**。<br>现有末次记录（now=2.033，第 ~122 帧）：基线 `lines=9758`、返工 `lines=18147`；实际发送量**未记录**。仅能按标称 400 行/s×墙钟粗估下界：基线 62.05s×400≈**24.8k 行**，返工 96.98s×400≈**38.8k 行**（未含 400ms tick，且 setInterval 可能漂移），两组输入明显不等量；慢组多运行约 34.9s，约多收 **14k 行（+56%）**。 | **未记录**；两组不同输入，不能用于等量对照 |
| 2 | 实际发送速率 | 计划值：20 行/50ms=**400 行/s**（另 400ms tick：A 每拍 1 行、B 每 2 拍 1 行）。fake Host 无发送时间戳/计数，**实测速率未记录**；Node `setInterval` 在负载下可漂移，现有记录无法核验。<br>`P1 arrival_s`（基线 `now=2.033: 8592.2`，返工 `: 13361.2`）不是墙钟发送速率：其分母是 **虚拟秒** `now`（`main.rs:2029-2043` 用 `now - last_drain_at`），被 墙钟/虚拟时间 比放大，不能当作真实行/s。 | **仅计划值，实测未记录** |
| 3 | 计时边界/结束条件 | 命令为 `--frames 180`，默认 60fps → **虚拟 3.0s**（约帧 0..179）；脚本事件按虚拟时间 `t=0.8..2.8` 调度（`dual-flood.json`），最后 `mark-end` 在虚拟 2.8s。harness 的真实停止条件是 **180 帧截断**，不是输入完成（fake Host 从未停发）。<br>P1 指标只按**虚拟间隔 ≥1.0s** 打印（`main.rs:2197-2204`）：现有日志只有 `now=0.000 / 0.017 / 1.017 / 2.033` 四条（约第 0/1/61/122 帧），P2 同四拍；**第 ~122 帧之后的 57–58 帧没有任何指标**，也没有运行结束时的最终指标。<br>因此 `drains/events/lines/renders`（基线 74/95/9758/22，返工 128/223/18147/76）、`backlog_max`（基线 14/1358，返工 14/285）、`queue_drops=0/0` 都是 **now=2.033 的快照**，不是结束值。两组都跑 180 帧，但返工墙钟 96.98s vs 基线 62.05s，慢组收集到更多输入、事件、drains、renders（至快照点：events 223 vs 95、drains 128 vs 74、renders 76 vs 22）。 | **固定帧截断；记录值为中途快照** |
| 4 | 最后一行追赶时间 | 无发送批次/最后一行时间戳、无逐行应用/渲染时间、无输入结束后的最终指标。`backlog_last` 仅是 now=2.033 快照（基线 10、返工 2）；`queue_drops=0/0` 也仅覆盖到该快照。**无法计算**“最后一行送达→应用/渲染”时间，也无法确认积压最终归零。 | **未记录** |
| 5 | 其他栏响应 | 场景脚本包含 12 个动作（t=0.8 layout-toggle、1.0/1.4/2.0/2.5/2.7 wheel、1.2 pane-copy、1.6/2.2 search-focus、1.7/2.3 paste、2.8 mark）；脚本按虚拟帧调度，日志有 `rune: 180 frames ...` 摘要说明未发生致命脚本失败。但现有 perf-p2 证据没有逐动作时间戳、完成回执、动作后副栏/搜索状态或树对比，也没有把脚本墙钟延迟与虚拟调度区分开；`actions.log`/tree 未随 x400 记录入库。 | **未记录逐动作完成/延迟/状态** |

**现有记录结论：不足。** 缺项清单：

1. 洪泛的实际发送批次数/行数、发送时间戳与实测发送速率（含间隔稳定性）；
2. 两组等量、等节奏的固定输入（现有为墙钟无限洪泛 + 固定 180 帧，慢组多收约 56% 输入）；
3. 输入结束后的最终状态指标（现有 P1/P2 仅到虚拟 2.033s，缺后 57–58 帧与结束值）；
4. 最后一行送达→应用/渲染的追赶时间、积压（EventHub/backlog）归零时间与归零后是否反弹；
5. 其他栏（滚动/复制/搜索/粘贴/标记）逐动作完成时间、延迟、状态证据；
6. 真实窗口（非 headless 强制重绘）的短时验证。

> 备注：现有 §4.3/§7.4 的“更慢运行收集更多事件/drains/renders + headless 强制重绘”是**解释性假设**，现有数据既没有发送量，也没有等量输入对照，不能据此排除“新实现追赶更慢/积压增长”。本报告 §2 才提供固定输入证据。

---

## 2. 一次固定输入对照

### 2.1 方法与同构性

- **输入固定**：临时 fake Host 副本（`b2-fixed-host.mjs`，不改仓内脚本）新增 `--fixed-total N`：
  - 等应用订阅 B 会话的 WS 就绪并收到初始 snapshot 后启动（避免启动竞态把订阅前积压算入输入节奏）；
  - B 会话每 **50ms** 通过墙钟定时器发 **20 行**（`B flood 1..8000`，固定序号），共 **400 批 = N=8000 行**；发送完最后一批立即 `clearInterval` 停止洪泛与 tick，并原子写 `send-summary.json` 与 `target.txt`；
  - 保留原 fake Host 的 400ms tick 流（A 每拍 1 行、B 每 2 拍 1 行），20s 洪泛期间恰为 **A 50 行 / B 25 行**；初始 snapshot 为 **A 30 / B 12**；
  - `target.txt` = 实际交付总行数（snapshot+洪泛+tick）= **8117**（两组、两次重复完全一致）。
  - 旧 `b2-fake-host.mjs` 的默认路径不变（不传 `--fixed-total` 时行为同 HEAD）；临时副本另加 `--marker-home` 解决 WSL 侧 home 路径与 Windows `SKYLIGHT_HOME` 比较要求（仅临时宿主用）。
- **结束条件**：不使用 180 帧截断。临时同构埋点（`SKYLIGHT_A2_HARNESS=1`，基线与新版本逐字相同）在每次 poll 记录 `A2_METRICS`（`epoch_ms/elapsed_ms/now/lines/events/drains/backlog_events/max_backlog/hub depth/renders/queue_drops/target`）并调用原 `log_p1_metrics`（新版本同时输出 P2）；当 `lines_applied >= target` 且 EventHub `hub=0/0/0` 且 `last_backlog_events=0` 时记 `A2_REACHED`；之后保持静默 **≥2s** 且虚拟时间 `now >= 2.9`（保证脚本最后 `mark-end` t=2.8 已执行）记 `A2_STOP`。headless 对 `tx.close_window()` 不退出主循环，故监督器见 `A2_STOP` 后留 1.2s 宽限、再按精确 PID 终止 exe（`run-meta.json` 记录 `stop_seen=1, killed_by_supervisor=1, rune_exit=143`；**无 rune 自然退出摘要/tree.json**，指标取 stderr 埋点/P1/P2 与 frames.log）。
- **参数与隔离**：`--frames 1500` 仅作上限（实际由上述条件停止）；`--size 1280x820 --scale 1 --script dual-flood.json --tree ...`；每次运行独立临时 `SKYLIGHT_HOME`/`SKYLIGHT_INSTANCE`（`a2fixed-<label>`），fake Host 用精确 PID 停止；`SKYLIGHT_SOURCE=host`、`SKYLIGHT_P1_METRICS=1`；环境变量经 `WSLENV` 传入 Windows exe。
- **exe**：
  - 基线：`git archive 8aabe77 deliverables/rune-prototype/app build/icon.ico shell/icon.png | tar -x` 到 `D:\rune-followup-a2\base-src`（**未用 git worktree**），在解包目录 `cargo build --offline --target-dir D:\rune-target-followup-base`，产物复制为 `D:\rune-followup-a2\bin\rune-base.exe`；
  - 新版本：`07cad26` 归档到 `after-src`，同法 `--target-dir D:\rune-target-followup-after`，复制为 `rune-after.exe`（app 与 `8513788` 逐字一致）；
  - 两者均为 debug；两源码树注入完全相同的 `followup_a2_poll` 钩子（未设置 `SKYLIGHT_A2_HARNESS` 时直接返回；仓内源码未改）。
  - 构建实况：两 cargo 均 **exit 0**。两 debug exe 并行 rust-lld 链接时内存压力极大（各自 4–10GB WS，机器 32GB），after 链接停滞；终止 after 的链接进程释放内存后 base 完成（`Finished dev profile ... in 32m 12s`），随后单独重跑 after 构建链接成功。未伪造任何构建/运行数据；仓库已有 `D:\rune-target` 未被覆盖。
- **脚本**：`dual-flood.json` 原样复制自 `evidence/perf-p2/scenarios/dual-flood.json`（12 个事件，t=0.8..2.8），两组完全相同。
- **可复现性**：主对照后按倒序（after→base）重复一轮；共 4 个运行，均达到 `lines=target=8117`。

### 2.2 输入侧实测（同量、同节奏）

| 运行 | 批数×每批 | 洪泛行数 | 首/末批间隔跨度 | 实测洪泛速率 | 批间隔 min/p50/p95/max | >100ms 间隔 | snapshot A/B | tick A/B | 交付总数 |
|---|---|---|---|---|---|---|---|---|---|
| fixed-base | 400×20 | 8000 | 20030 ms | 398.402 行/s | 49/50/51/52 ms | 0 | 30/12 | 50/25 | **8117** |
| fixed-after | 400×20 | 8000 | 20034 ms | 398.323 行/s | 49/50/51/52 ms | 0 | 30/12 | 50/25 | **8117** |
| fixed-base-2（重复） | 400×20 | 8000 | 20036 ms | 398.283 行/s | 49/50/51/51 ms | 0 | 30/12 | 50/25 | **8117** |
| fixed-after-2（重复） | 400×20 | 8000 | 20038 ms | 398.243 行/s | 49/50/51/52 ms | 0 | 30/12 | 50/25 | **8117** |

- 发送侧数据来自 `send-summary.json`（`floodFirstBatchAtMs/floodLastBatchAtMs/floodSpanMs/actualRatePerSec/batchGap*`）；4 次运行实际速率 398.2–398.4 行/s（与计划 400 的 -0.4% 来自定时器抖动），批间隔稳定 49–52ms，无 >100ms 停顿。两组交付量完全相同（8117），最终 `lines_applied=8117` 完全匹配。

### 2.3 运行/追赶/积压对照（主对照）

| 指标 | 基线 `fixed-base` | 新版本 `fixed-after` |
|---|---|---|
| 运行总墙钟（run-meta，含启动/停止宽限） | 36.80 s | 26.96 s |
| 洪泛结束时（对应末批后首个轮询）`A2` lines / events / drains / renders | 5197 / 70 / 65 / 14 | 8117 / 108 / 77 / 25 |
| 洪泛结束时 `hub`（EventHub 当前深度 events/lines/control） | **13 / 2920 / 0** | **0 / 0 / 0** |
| `max_backlog`（EventHub drain 前深度峰值 events/lines） | **15 / 2920** | **14 / 403** |
| `hub` 全运行实测峰值（events/lines） | 13 / 2920 | 1 / 4 |
| `queue_drops`（events/lines，全运行） | **0 / 0** | **0 / 0** |
| 末批→首个 `lines==target` 轮询 | **10018 ms** | **451 ms** |
| 末批→`A2_REACHED`（lines≥target 且 hub=0/0/0 且 backlog_events=0） | **11671 ms** | **1312 ms** |
| 末批→下一轮询（渲染追平观测上界） | 11729 ms | 1350 ms |
| `A2_REACHED` 时刻（elapsed / 虚拟 now） | 31.79 s / 1.817 | 21.43 s / 1.250 |
| `A2_REACHED` 时 P1 drains / events / lines / renders | 72 / 83 / 8117 / 20 | 78 / 108 / 8117 / 26 |
| `A2_REACHED` 时 P1 `gated` / `pressure` / `refresh_s` | 43 / Medium / 0.033 | 0 / High / 0.050 |
| `A2_REACHED` 时 P1 `coalesced` / `max_batch` | 15 / 512 | 20 / 401 |
| `A2_REACHED` 时 `backlog_last` / hub / backlog 归零 | 0 / 0/0/0 / 是 | 0 / 0/0/0 / 是 |
| `A2_STOP` 时刻（elapsed / 虚拟 now） | 34.92 s / 2.917 | 25.14 s / 2.917 |
| `A2_REACHED`→`A2_STOP`（≥2s 静默 + 等脚本到 2.8/2.9 虚拟秒） | 3136 ms | 3704 ms |
| `A2_STOP` 时 P1 drains / events / lines / renders / queue_drops | 140 / 86 / 8117 / 21 / 0/0 | 183 / 108 / 8117 / 26 / 0/0 |
| `A2_STOP` 时 P1 `backlog_max` / `backlog_last` / `pressure` | 15/2920 / 0 / Low | 14/403 / 0 / Low |
| `A2_STOP` 时 P2 `log_rows`（hit/miss/total） | 基线无 P2 指标 | 10096/1345/11441 |
| `A2_STOP` 时 P2 `main_rows` / `split_rows` | — | 4639/135 / 5457/1210 |
| `A2_STOP` 时 P2 `content` / `log_cache_len` / `log_evict` / `log_clears` | — | 10334/1290 / 512/1290 / 833/0 / 4 |
| 最终 `lines_applied` vs `target` | 8117 / 8117（match） | 8117 / 8117（match） |

补充（新版本 P2 有界性）：`A2_REACHED`（now=1.250）时 `log_rows=8595/1290/9885`、`main_rows=4018/80`、`split_rows=4577/1210`、`content=8778/1290`、`log_cache_len=512/1290`、`log_evict=778/0`、`log_clears=4`、`row_theme_clears=0`。行缓存长度始终 ≤512、content 1290 < 4096 上限；无无界增长（基线 `8aabe77` 无 `P2_METRICS`，不做 P2 基线数字对比）。

**重复对照（倒序 after-2 → base-2）**：同样输入 8117、速率 398.2–398.3 行/s。

| 指标 | 基线 `fixed-base-2` | 新版本 `fixed-after-2` |
|---|---|---|
| 末批→`A2_REACHED`（追平并静默） | 11042 ms | 1559 ms |
| `A2_REACHED` elapsed / now / renders | 31.16 s / 1.817 / 19 | 21.69 s / 1.267 / 27 |
| `A2_STOP` elapsed / now / renders | 34.12 s / 2.917 / 20 | 25.43 s / 2.917 / 27 |
| `max_backlog` events/lines；hub 峰值 | 14/2941；13/2921 | 14/425；1/4 |
| `queue_drops`；最终 lines/target | 0/0；8117/8117 | 0/0；8117/8117 |

两次对照方向一致：新版本积压峰值低约 6–7 倍、末批后追赶时间 1.3–1.6s vs 基线 11.0–11.7s。

### 2.4 其他栏动作与帧时间（同脚本）

- 12 个动作均按同一虚拟帧序号执行（frame 48→168 对应 now 0.800→2.800），两组均无缺失、无 `script:` 失败、无 panic/error；`actions.log` 中 `devices.list` 约每 2.0s 一次持续全程，宿主 RPC 轮询未中断。
- 动作触发的墙钟时刻（该虚拟帧首个 A2 轮询；主对照，ms；完整表见 `followup-a2-logs/supplement.txt`）：

| 动作（虚拟 t / 帧） | 基线 elapsed | 新版本 elapsed |
|---|---|---|
| layout-toggle (0.8 / 48) | 1116.5 | 1209.6 |
| wheel-up (1.0 / 60) | 6781.8 | 7930.5 |
| pane-copy (1.2 / 72) | 13038.4 | 18797.5 |
| wheel-down (1.4 / 84) | 18640.9 | 21819.1 |
| search-focus (1.6 / 96) | 24594.3 | 22396.8 |
| paste-A tick (1.7 / 102) | 28171.2 | 22674.2 |
| wheel-up2 (2.0 / 120) | 32425.8 | 23498.5 |
| search-focus2 (2.2 / 132) | 33017.8 | 23971.4 |
| paste-space (2.3 / 138) | 33380.7 | 24253.5 |
| wheel-up540 (2.5 / 150) | 33476.6 | 24328.2 |
| wheel-down540 (2.7 / 162) | 34217.5 | 24572.6 |
| mark-end (2.8 / 168) | 34665.8 | 24949.3 |

- 说明：脚本事件按**虚拟时间**触发，墙钟 elapsed 中包含强制离屏帧的耗时；两组在洪泛阶段都被拖慢（基线在虚拟 1.2→1.7 区间约 5.1–5.6s/0.2s 虚拟秒，新版本在 1.0→1.2 区间约 10.9s，但 1.4 后已追平并更早完成到 `mark-end`）。因此“正常”的判据是：**动作全部执行、无失败/崩溃、帧持续 Drawn、宿主 RPC 未断**；不能据此断言真实窗口视觉延迟（见 §4）。
- headless `SKYLIGHT_R3_FRAME_LOG`（`kind=enc outcome=Drawn`，含强制离屏绘制，非真实窗口帧率）：

| 阶段 | 基线 | 新版本 |
|---|---|---|
| 洪泛 20s 内 | 83 帧，span 18.37s，dt p50/p95/max **33/1735/1988 ms**，update_ms mean/p95/max **223.6/1734.5/1988.0** | 72 帧，span 19.38s，dt p50/p95/max **33/958/1005 ms**，update_ms mean/p95/max **272.3/957.9/1005.0** |
| 启动→`A2_STOP` | 175 帧，span 34.86s，dt p50/p95/max 54/1728/1988 ms，update mean/p95/max 199.4/1727.8/1988.0 | 175 帧，span 25.07s，dt p50/p95/max 42/915/1005 ms，update mean/p95/max 143.5/915.4/1005.0 |

两版本在洪泛阶段每帧 update 峰值约 1.0–2.0s，属 headless 离屏强制绘制 + debug 的压力表现；新版本在同样 8117 行交付下更快结束（175 帧固定到虚拟 2.917，墙钟 25.1s vs 34.9s）。

### 2.5 与 x400 现有记录的差异解释及判定

- x400 旧记录的问题在于：180 帧固定截断 + 墙钟无限洪泛使慢组（after，96.98s vs 62.05s）约多收 35s 输入（约 +14k 行），且 P1/P2 只记录到虚拟 2.033s 的快照，不能区分“慢导致多收”与“实现追赶更慢”。
- 固定输入（同 8117 行、同 50ms 批节奏、同脚本、无 180 帧截断、运行到追平并静默 ≥2s）下：**新版本没有更慢**，反而末批追赶快 7–9 倍（1.31s vs 11.67s；重复 1.56s vs 11.04s），EventHub 峰值积压低 6–7 倍（403 vs 2920 行；hub 1/4 vs 13/2920），`queue_drops=0/0`，积压归零且在 `A2_STOP` 保持为 0；两轮重复一致。
- 因此判定 **非阻塞（仅强制重绘/测试反馈放大）**：未观察到新实现积压持续增长、追赶退化或其他栏饥饿；旧记录中的 x400 墙钟差距可由输入不等量（慢组多收）+ 180 帧截断/中途快照 + headless 强制重绘与副栏整窗替换成本解释，不构成本轮阻塞依据。**本轮不修改产品代码**，无需给出阻塞修复；若后续真实窗口复核发现另外问题，再按约定由协调方派工（例如同帧失效通知合并，但须保持选择/滚动语义）。

---

## 3. 判定（按专家标准）

| 标准 | 固定输入证据 | 结论 |
|---|---|---|
| 同输入追赶时间接近或更快 | 末批→追平：基线 11.67s / 新版本 1.31s（重复 11.04s / 1.56s） | 新版本明显更快，不慢于基线 |
| 无持续积压增长 | 基线 `max_backlog=15/2920`、hub 峰值 13/2920；新版本 `14/403`、hub 峰值 1/4；到达后 `backlog_last=0`、hub=0/0/0，`queue_drops=0/0` | 新版本无积压增长 |
| 其他栏动作正常 | 12/12 动作均执行、无脚本失败/panic、宿主 RPC 持续、帧全部 Drawn | 未见冻结/失败（无视觉断言） |
| x400 差距可解释 | 旧记录：不等量输入（慢组约 +56%）+ 180 帧截断 + 2.033s 快照 + 强制重绘；固定输入下新版本更快 | 可解释 |

**最终判定：非阻塞（仅强制重绘/测试反馈放大）。**

---

## 4. 边界、未验证项与未做事项

1. **模拟边界**：全部为 **debug + headless 离屏 `--tree`（强制绘制）** 结果，不是真实窗口渲染/显示管线性能结论；真实窗口短时复核由其他 worker 负责，本轮**未做/未验证**。
2. **进程结束方式**：`tx.close_window()` 在 headless 下不退出循环，exe 在 `A2_STOP` 后由监督器精确 PID 终止（`killed_by_supervisor=1`，exit 143）；因此**没有** rune 自然退出摘要/`tree.json`，无最终树对比。指标来自同构临时埋点 `A2_*`、既有 P1/P2 输出和 `SKYLIGHT_R3_FRAME_LOG`。埋点只增不改原日志调用；未设置 `SKYLIGHT_A2_HARNESS` 时无行为影响。
3. **其他栏动作判据**：以“脚本 12 事件按虚拟帧全部触发、无 `script:` 失败/panic、帧持续完成、RPC 轮询持续”为依据；**未**逐动作断言副栏/搜索/选择后的 UI 状态、可见文本或布局树（无截图、无非 headless 最终树），也未测真实用户输入的响应延迟。
4. **P2 基线**：`8aabe77` 没有 `P2_METRICS`，故 P2 数字仅展示新版本有界性（cache 512/content 1290，evict 833/0，clears 4），不能做 P2 前后对比。
5. **临时件**：固定输入 fake Host、埋点、run_fixed 脚本、analyses 与构建目录均在仓外临时目录（已清理），仓内仅保留本报告与 `followup-a2-logs/` 小文本摘录；**未改** `host/**`、`test/**`、`mcp/**`、产品/脚本/配置；未接真机、未启动/安装/杀桌面明窗/宿主、未截图、未 push/合并 main/动其它分支。
6. **未验证/未做**：真实窗口与真实硬件性能、真实 Host 桌面进程联合路径、长时运行稳定性、其他专家跟进事项（另派）；固定输入 N=8000 为任务建议值（20×400×50ms=20s），结果已做一次倒序重复确认；如需更大 N 或更长运行，另行测试。

---

## 5. 证据文件（本目录）

- `followup-a2.md`（本报告）
- `followup-a2-logs/base-send-summary.json`、`after-send-summary.json`：固定输入发送侧（批数/行数/首末批时间戳/速率/间隔/交付总数）
- `followup-a2-logs/base-run-meta.json`、`after-run-meta.json`：运行墙钟/退出码/监督器终止标记
- `followup-a2-logs/base-key.log`、`after-key.log`：`A2_METRICS`/`A2_REACHED`/`A2_STOP` 与同 `now` P1/P2 关键行摘录（完整 stderr 未入库）
- `followup-a2-logs/supplement.txt`：倒序重复对照关键值、12 动作墙钟时刻、`frames.log` 阶段统计
- 对应 `D:\rune-followup-a2\` 临时完整日志在取证后已清理；旧 x400 依据仍见 `../perf-p2/` 原证据文件。
