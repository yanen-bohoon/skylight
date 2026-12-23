# 明窗 A/B 性能冒烟报告（自动生成）

> 本报告是冒烟结果，只验证链路、版本归属、完整性与校验器；**不能当正式性能数据**。

## 版本与口径

- profile：`smoke`，每轮 330 行 + 13 条模拟/工作流记录，1 对
- A：`ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40`，tree `474a9f9288ea4fa826b38e65dd57a0b9bba0ce6f`，archive SHA256 `fe6e65e1382385ed26bd896768c1e8b3e24f46ee4ed6d4bb0131d918f6dfe968`
- B：`f1630e0252bc4f6054f33adf46f40b464a3259e3`，tree `2151c50daf5d81fc033fff279928c211297b62b5`，archive SHA256 `03997ef33d82db3cff7e98f3e225b4e5ac1f3de8926104758720f237787cec81`
- 可区分生产文件：14 项；运行期实际加载哈希由 validate 逐轮核对。
- 配置/工具指纹：`aba6b8c6119923091cd38645786b0507fca100ce93c8ab8bf15b1ed990272e29`
- 环境：Windows 10.0.19044，AMD Ryzen Threadripper 1950X 16-Core Processor ，32 逻辑核，31.88 GiB；Node v24.15.0；Electron 44.12.2（内嵌 Node 24.23.0）。

## 运行顺序与有效性

- 计划顺序：1A → 2B
- 有效轮：1A、2B；无效轮：0。

## 完整性校验

- 结果：通过；逐轮失败项 0 个。
  - 第 1 轮 A：通过
  - 第 2 轮 B：通过

## 原始轮次关键值

| 轮次 | 版本 | Host ready ms | 冷启动挂载 ms | 窗口复开 ms | 模拟烧录 ms | 轮前/轮后整机 CPU% |
|---|---:|---:|---:|---:|---:|---:|
| 1 | A | 1246.03 | 927.29 | 825.22 | 336.05 | 14/14 |
| 2 | B | 1351.90 | 886.11 | 725.36 | 343.92 | 11/10 |

## 对照结论（自动判定）

- 判定分布：证据不足（样本不足） 78

| 指标 | A 中位 [min,max] | B 中位 [min,max] | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| startup.hostReadyMs | 1246.03 [1246.03, 1246.03] (n=1) | 1351.90 [1351.90, 1351.90] (n=1) | — ms | — | 证据不足（样本不足） |
| startup.frontendColdMs | 927.29 [927.29, 927.29] (n=1) | 886.11 [886.11, 886.11] (n=1) | — ms | — | 证据不足（样本不足） |
| startup.frontendReadyColdMs | 1164.47 [1164.47, 1164.47] (n=1) | 1129.64 [1129.64, 1129.64] (n=1) | — ms | — | 证据不足（样本不足） |
| startup.frontendWarmMs | 825.22 [825.22, 825.22] (n=1) | 725.36 [725.36, 725.36] (n=1) | — ms | — | 证据不足（样本不足） |
| startup.frontendReadyWarmMs | 851.17 [851.17, 851.17] (n=1) | 785.52 [785.52, 785.52] (n=1) | — ms | — | 证据不足（样本不足） |
| startup.flashMs | 336.05 [336.05, 336.05] (n=1) | 343.92 [343.92, 343.92] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.throughput | 6633.50 [6633.50, 6633.50] (n=1) | 6666.67 [6666.67, 6666.67] (n=1) | — B/s | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.wsP50 | 32.00 [32.00, 32.00] (n=1) | 32.00 [32.00, 32.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.wsP95 | 48.00 [48.00, 48.00] (n=1) | 47.00 [47.00, 47.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.mcpP50 | 3.16 [3.16, 3.16] (n=1) | 3.01 [3.01, 3.01] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.mcpP95 | 4.32 [4.32, 4.32] (n=1) | 4.97 [4.97, 4.97] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.domP50 | 71.00 [71.00, 71.00] (n=1) | 57.00 [57.00, 57.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.sustained-concurrent.domP95 | 143.00 [143.00, 143.00] (n=1) | 143.00 [143.00, 143.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.burst-concurrent.throughput | 97560.98 [97560.98, 97560.98] (n=1) | 111111.11 [111111.11, 111111.11] (n=1) | — B/s | — | 证据不足（样本不足） |
| scenario.burst-concurrent.wsP50 | 41.00 [41.00, 41.00] (n=1) | 34.00 [34.00, 34.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.burst-concurrent.wsP95 | 41.00 [41.00, 41.00] (n=1) | 35.00 [35.00, 35.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.burst-concurrent.mcpP50 | 1.97 [1.97, 1.97] (n=1) | 2.34 [2.34, 2.34] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.burst-concurrent.mcpP95 | 3.16 [3.16, 3.16] (n=1) | 4.85 [4.85, 4.85] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.burst-concurrent.domP50 | 47.00 [47.00, 47.00] (n=1) | 41.00 [41.00, 41.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.burst-concurrent.domP95 | 48.00 [48.00, 48.00] (n=1) | 42.00 [42.00, 42.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-agent.throughput | 190476.19 [190476.19, 190476.19] (n=1) | 195121.95 [195121.95, 195121.95] (n=1) | — B/s | — | 证据不足（样本不足） |
| scenario.slow-agent.wsP50 | 40.00 [40.00, 40.00] (n=1) | 40.00 [40.00, 40.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-agent.wsP95 | 40.00 [40.00, 40.00] (n=1) | 40.00 [40.00, 40.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-agent.mcpP50 | 2.09 [2.09, 2.09] (n=1) | 2.52 [2.52, 2.52] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-agent.mcpP95 | 2.63 [2.63, 2.63] (n=1) | 5.53 [5.53, 5.53] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-agent.domP50 | 47.00 [47.00, 47.00] (n=1) | 45.00 [45.00, 45.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-agent.domP95 | 48.00 [48.00, 48.00] (n=1) | 46.00 [46.00, 46.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-websocket.throughput | 6600.66 [6600.66, 6600.66] (n=1) | 6584.36 [6584.36, 6584.36] (n=1) | — B/s | — | 证据不足（样本不足） |
| scenario.slow-websocket.wsP50 | 1210.00 [1210.00, 1210.00] (n=1) | 1213.00 [1213.00, 1213.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-websocket.wsP95 | 1211.00 [1211.00, 1211.00] (n=1) | 1214.00 [1214.00, 1214.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-websocket.mcpP50 | 2.23 [2.23, 2.23] (n=1) | 2.30 [2.30, 2.30] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-websocket.mcpP95 | 2.28 [2.28, 2.28] (n=1) | 2.43 [2.43, 2.43] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-websocket.domP50 | 44.00 [44.00, 44.00] (n=1) | 48.00 [48.00, 48.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.slow-websocket.domP95 | 44.00 [44.00, 44.00] (n=1) | 48.00 [48.00, 48.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.agent-reconnect.throughput | 7079.65 [7079.65, 7079.65] (n=1) | 7017.54 [7017.54, 7017.54] (n=1) | — B/s | — | 证据不足（样本不足） |
| scenario.agent-reconnect.wsP50 | 19.00 [19.00, 19.00] (n=1) | 33.00 [33.00, 33.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.agent-reconnect.wsP95 | 47.00 [47.00, 47.00] (n=1) | 46.00 [46.00, 46.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.agent-reconnect.mcpP50 | 2.79 [2.79, 2.79] (n=1) | 2.93 [2.93, 2.93] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.agent-reconnect.mcpP95 | 4.43 [4.43, 4.43] (n=1) | 3.99 [3.99, 3.99] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.agent-reconnect.domP50 | 70.00 [70.00, 70.00] (n=1) | 72.00 [72.00, 72.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.agent-reconnect.domP95 | 134.00 [134.00, 134.00] (n=1) | 156.00 [156.00, 156.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.flash-recovery.throughput | 8791.21 [8791.21, 8791.21] (n=1) | 6299.21 [6299.21, 6299.21] (n=1) | — B/s | — | 证据不足（样本不足） |
| scenario.flash-recovery.wsP50 | 32.00 [32.00, 32.00] (n=1) | 30.00 [30.00, 30.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.flash-recovery.wsP95 | 46.00 [46.00, 46.00] (n=1) | 46.00 [46.00, 46.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.flash-recovery.mcpP50 | 2.55 [2.55, 2.55] (n=1) | 2.34 [2.34, 2.34] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.flash-recovery.mcpP95 | 5.10 [5.10, 5.10] (n=1) | 2.99 [2.99, 2.99] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.flash-recovery.domP50 | 53.00 [53.00, 53.00] (n=1) | 97.00 [97.00, 97.00] (n=1) | — ms | — | 证据不足（样本不足） |
| scenario.flash-recovery.domP95 | 159.00 [159.00, 159.00] (n=1) | 158.00 [158.00, 158.00] (n=1) | — ms | — | 证据不足（样本不足） |
| memory.idle-end.runtimeMiB | 91.89 [91.89, 91.89] (n=1) | 88.87 [88.87, 88.87] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.idle-end.treeMiB | 337.91 [337.91, 337.91] (n=1) | 418.33 [418.33, 418.33] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.sustained-concurrent.runtimeMiB | 90.02 [90.02, 90.02] (n=1) | 89.12 [89.12, 89.12] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.sustained-concurrent.treeMiB | 489.77 [489.77, 489.77] (n=1) | 494.56 [494.56, 494.56] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.burst-concurrent.runtimeMiB | 90.33 [90.33, 90.33] (n=1) | 89.25 [89.25, 89.25] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.burst-concurrent.treeMiB | 504.55 [504.55, 504.55] (n=1) | 524.35 [524.35, 524.35] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.slow-agent.runtimeMiB | 90.61 [90.61, 90.61] (n=1) | 90.38 [90.38, 90.38] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.slow-agent.treeMiB | 508.66 [508.66, 508.66] (n=1) | 528.85 [528.85, 528.85] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.slow-websocket.runtimeMiB | 90.55 [90.55, 90.55] (n=1) | 91.50 [91.50, 91.50] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.slow-websocket.treeMiB | 522.98 [522.98, 522.98] (n=1) | 558.14 [558.14, 558.14] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.agent-reconnect.runtimeMiB | 89.35 [89.35, 89.35] (n=1) | 93.57 [93.57, 93.57] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.agent-reconnect.treeMiB | 538.65 [538.65, 538.65] (n=1) | 590.37 [590.37, 590.37] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.flash-recovery.runtimeMiB | 90.25 [90.25, 90.25] (n=1) | 83.07 [83.07, 83.07] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.flash-recovery.treeMiB | 569.23 [569.23, 569.23] (n=1) | 591.46 [591.46, 591.46] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.warm-frontend.runtimeMiB | 87.56 [87.56, 87.56] (n=1) | 83.00 [83.00, 83.00] (n=1) | — MiB | — | 证据不足（样本不足） |
| memory.warm-frontend.treeMiB | 463.75 [463.75, 463.75] (n=1) | 460.85 [460.85, 460.85] (n=1) | — MiB | — | 证据不足（样本不足） |
| cpu.idle.runtimePercent | 0.00 [0.00, 0.00] (n=1) | 0.00 [0.00, 0.00] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.idle.treePercent | 0.76 [0.76, 0.76] (n=1) | 1.07 [1.07, 1.07] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.sustained-concurrent.runtimePercent | 2.22 [2.22, 2.22] (n=1) | 12.93 [12.93, 12.93] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.sustained-concurrent.treePercent | 14.06 [14.06, 14.06] (n=1) | 28.91 [28.91, 28.91] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.burst-concurrent.runtimePercent | 0.00 [0.00, 0.00] (n=1) | 1.07 [1.07, 1.07] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.burst-concurrent.treePercent | 7.29 [7.29, 7.29] (n=1) | 6.42 [6.42, 6.42] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.slow-agent.runtimePercent | 0.00 [0.00, 0.00] (n=1) | 1.16 [1.16, 1.16] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.slow-agent.treePercent | 1.74 [1.74, 1.74] (n=1) | 4.66 [4.66, 4.66] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.slow-websocket.runtimePercent | 0.57 [0.57, 0.57] (n=1) | 0.56 [0.56, 0.56] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.slow-websocket.treePercent | 5.09 [5.09, 5.09] (n=1) | 2.81 [2.81, 2.81] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.agent-reconnect.runtimePercent | 1.83 [1.83, 1.83] (n=1) | 0.00 [0.00, 0.00] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.agent-reconnect.treePercent | 8.26 [8.26, 8.26] (n=1) | 9.23 [9.23, 9.23] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.flash-recovery.runtimePercent | 3.80 [3.80, 3.80] (n=1) | 5.00 [5.00, 5.00] (n=1) | — % one core | — | 证据不足（样本不足） |
| cpu.flash-recovery.treePercent | 13.30 [13.30, 13.30] (n=1) | 10.00 [10.00, 10.00] (n=1) | — % one core | — | 证据不足（样本不足） |

- A/B 每版仅 3 轮。判定顺序：3 对配对差方向不一致 → 证据不足；|中位差| ≤ 测量分辨率 → 持平（分辨率内）；组内范围重叠且差值 ≤ 噪声带一半 → 持平（噪声内）；范围重叠但差值更大 → 证据不足（范围重叠）；范围不重叠且方向一致才判改善/退化。
- 测量分辨率：Date.now 计时（WS/DOM）按 1ms，MCP RTT 按 0.1ms，内存按 0.01MiB，CPU 按 0.05 个百分点；小于分辨率的变化不宣称胜负。
- MCP 在突发/停读/慢观察段每轮可能只有 1 个计时样本，P50=P95 是单值，不构成尾延迟分布。
- 内存是阶段末 PrivateMemorySize64，不是 RSS/峰值；CPU 是累计 CPU 秒差/墙钟差，100% 代表一个逻辑核。
- DOM 是 MutationObserver 检出非零布局高度的叶节点，可能含 overscan，不证明视口裁剪后的可见性或屏幕像素。
- 吞吐从最后一行 WS 收到时间减第一行注入时间计算；慢观察段包含主动暂停，不代表容量上限。

## 负例自检

- 结果：通过（所有负例被拒绝，原件通过）
  - empty-object：拒绝，exit=1，codes=schema, label-mismatch, round-number-mismatch, commit-mismatch
  - empty-scenarios：拒绝，exit=1，codes=scenario-count, persistence-missing, raw-missing, sample-missing
  - delete-one-line：拒绝，exit=1，codes=ws-raw-sequence, ws-summary-tampered, ws-summary-tampered, ws-summary-tampered
  - duplicate-one-line：拒绝，exit=1，codes=mcp-raw-sequence, mcp-summary-tampered, mcp-summary-tampered, mcp-summary-tampered
  - strip-dom：拒绝，exit=1，codes=dom-empty, dom-last-missing
  - swap-source-b-to-a：拒绝，exit=1，codes=commit-mismatch, tree-mismatch, archive-snapshot-mismatch, expected-commit-mismatch
  - 原件 第 1 轮 A：通过
  - 原件 第 2 轮 B：通过

## 独立复算

- 结果：通过；复算对：pair 1。
  - 第 1 轮 A：持续 DOM P95 重算 143.00ms（报告 143.00），整树私有内存 489.77 MiB，序列完整=true
  - 第 2 轮 B：持续 DOM P95 重算 143.00ms（报告 143.00），整树私有内存 494.56 MiB，序列完整=true
  - A 组中位对照：DOM P95 重算 143.00 vs summary 143.00；整树内存 489.77 vs 489.77
  - B 组中位对照：DOM P95 重算 143.00 vs summary 143.00；整树内存 494.56 vs 494.56

## 限制

- 输入只经过模拟串口传输；烧录只走真实 withFlashSuspended 的挂起/输出/恢复，不调用真实 serial.flash/esptool。
- 端口目录为空、迁移/acquire 关闭；Host ready 不含安装器、ASAR 读取与真实配置迁移。
- 内存为 PrivateMemorySize64 阶段末值，不是 RSS/峰值；CPU 为累计 CPU 秒差/墙钟差，100% = 一个逻辑核。
- DOM 只证明非零布局高度的叶节点出现，可能含 overscan，不证明视口裁剪后的可见性或屏幕像素。
- 3 轮/版的配对差在噪声内或方向不一致时，报告中一律标“持平/证据不足”，不强行给胜负。

## 复跑

```powershell
node scripts/runtime-perf/run.mjs --profile smoke
node scripts/runtime-perf/validate.mjs --evidence C:\Users\Administrator\AppData\Local\Temp\skylight-perf-clean\deliverables\evidence\runtime-perf\smoke --manifest C:\Users\Administrator\AppData\Local\Temp\skylight-perf-clean\deliverables\evidence\runtime-perf\smoke\manifest.json --profile smoke
node scripts/runtime-perf/recompute.mjs --evidence C:\Users\Administrator\AppData\Local\Temp\skylight-perf-clean\deliverables\evidence\runtime-perf\smoke --pair 1 --profile smoke
```