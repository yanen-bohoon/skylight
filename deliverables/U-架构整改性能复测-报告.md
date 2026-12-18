# 架构整改前后性能复测（item 106）

- 分支：`perf-retest`，从 main `f1630e0` 切出；本报告所在提交见 `git log -1 --format=%H`。
- 复测对象：A = `ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40`（整改前审计快照）；B = `f1630e0252bc4f6054f33adf46f40b464a3259e3`（阶段 0–4 收口）。
- 执行时间：2026-12-18T00:07:21Z 至 00:13:20Z，同机串行 A/B/B/A/A/B（3 对，每版 3 轮）。
- 环境：Windows 10.0.19044，AMD Ryzen Threadripper 1950X 16-Core（32 逻辑核），31.88 GiB；控制器 Node `v24.15.0`；Host 为 Electron `44.12.2` 的 `ELECTRON_RUN_AS_NODE=1`，内嵌 Node `24.23.0`；内置 HTTP MCP；真实 Electron 窗口/前端；仅串口传输与烧录进度模拟。
- 产品代码未改动；未安装/替换安装；未操作真实设备、真实凭据或真实 `~/.dsh` / `%LOCALAPPDATA%\skylight`。

## 1　执行摘要

6 个正式轮次全部有效（无失败、无重跑）：每轮 8300 行输入全部按序到达 WS、MCP 与归档，丢失 0、重复 0；归档 8313 条记录（8300 rx + 11 模拟烧录进度 + 2 工作流），坏记录 0；raw 664000 字节、lost 0。A/B 的 14 个可区分生产文件均由运行期实际加载哈希核对，版本归属可区分，不存在“以为跑 A 实际跑 B”。

结论按“改善 / 退化 / 持平 / 证据不足”分开：

- **明确的退化（与噪声相比幅度大、组内范围不重叠）**：空闲阶段完整产品树私有内存中位 A **340.39 MiB** → B **426.95 MiB**（中位差 **+86.56 MiB，+25.4%**；配对差中位 **+83.95 MiB，+24.7%**）。逐进程看，增量几乎全部来自 GPU 进程：A 三次为 105.2/105.4/106.0 MiB，B 为 193.2/191.4/193.2 MiB（约 +88 MiB）；Host 自身中位反而从 93.46 降到 88.88 MiB（中位差 -4.59 MiB，配对差中位 -4.49 MiB）。持续并读阶段完整树中位 554.52 → 566.03 MiB（中位差 **+11.51 MiB，+2.1%**；配对差中位 **+12.34 MiB，+2.2%**），同样是 GPU +10 MiB 左右、渲染器 +4 MiB，被 Host/壳的小幅下降部分抵消。
- **需要谨慎看的退化**：突发段整树 CPU 6.29 → 14.48 个百分点（100% = 一个逻辑核），观察端停读段整树 CPU 6.82 → 15.94 个百分点。两者组内范围不重叠，但突发段窗口只有几十毫秒、CPU 计时粒度粗；观察端停读段是 1.2 秒的人为暂停窗口、前端仍在消费，故只能说明“这两个阶段 B 的整树 CPU 更高”，不能外推到稳定吞吐或真实卡顿。
- **幅度有限、证据弱的改善**：突发段 MCP P50 2.87 → 2.31 ms（每轮仅 2 个计时样本）、Agent 停读段 DOM P50 25 → 17 ms（Date.now 1ms 分辨率）、模拟烧录恢复段 DOM P50 73 → 70 ms；Host 运行内存配对差中位：空闲 -4.49 MiB（中位差 -4.59）、Agent 停读段 -4.25 MiB（中位差 -4.90）。它们方向一致且组内范围不重叠，但样本少/分辨率有限，不能据此宣称整体更快。
- **没有可判定差异**：启动/复开、持续吞吐、各场景 WS 延迟、MCP 尾延迟、多数 DOM 分位、持续/突发/闪存阶段的内存与 CPU；78 项指标中 51 项因三对配对差方向不一致判为证据不足，4 项因组内范围重叠判为证据不足，14 项判为持平（分辨率内或噪声内）。详细分布见第 5 节。
- **完整性**：所有轮次 WS/MCP 序列严格递增且内容哈希匹配；归档 8300 个序号严格相等；Agent 重连保持会话与游标（cursor 8001→8201，首条 8000）；观察端停读期间真实前端继续消费（DOM 观测数从 0 增至 29–64），恢复后 WS 补齐；模拟烧录真实经历 connected→flashing→connected，11 条进度在前端出现。
- **持久化**：accepted=persisted=8313、rejected=0、failure=null；A 第 4/5 轮阶段末 durable 为 8213（最后 100 行尚未 fsync），正常关闭后三版均排空到 8313。未把“可读文件”当成“已 fsync”。

## 2　两版本源码、快照与运行期归属

### 2.1 快照校验

| 项目 | A | B |
|---|---|---|
| commit | `ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40` | `f1630e0252bc4f6054f33adf46f40b464a3259e3` |
| tree | `474a9f9288ea4fa826b38e65dd57a0b9bba0ce6f` | `2151c50daf5d81fc033fff279928c211297b62b5` |
| archive SHA256 | `fe6e65e1382385ed26bd896768c1e8b3e24f46ee4ed6d4bb0131d918f6dfe968` | `03997ef33d82db3cff7e98f3e225b4e5ac1f3de8926104758720f237787cec81` |
| `git get-tar-commit-id` | 与 commit 相同 | 与 commit 相同 |
| 逐文件源码哈希 | 147 个运行时文件 | 163 个运行时文件 |
| 快照写入 | 只读（0444/只读属性） | 只读 |

`prepare.mjs` 对 14 个关键生产文件额外执行 `git cat-file blob <commit>:<path>` 与解包文件逐字节对照，全部一致；`.baseline-source.json` 记录 commit、tree、archive SHA256、archive commit id 与逐文件 SHA256。每轮运行前后重新计算全部 147/163 个文件哈希，6 轮均无变化；验证器同时核对 `sourceIntegrityBefore/After`。

### 2.2 运行期实际加载来源

Host 在 fixture 启动时读取自己即将导入的 14 个生产文件并计算 SHA256，与快照标记和 manifest 三方核对；壳加载器在导入前计算 `shell/main.mjs` 的 SHA256；前端 `client.js` 通过 CDP `Page.getResourceContent` 读取实际加载的文件内容再计算 SHA256；`window.html` 同样核对。选取三个已变模块作为可核对样例：

| 文件 | A SHA256 | B SHA256 |
|---|---|---|
| `host/serial-session.js` | `63ecc04db98c3faf17f3de29546bc81e5b5ec27b44043889cabeb9f9bccb2a02` | `cec1067c83b9f234ab7826eefd73e3baf9a498b5ab4bca4ae881fb5b7bed23e7` |
| `shell/main.mjs` | `7d6f4df689f39030831fb6658558868fd8d487f65d556ef91b525f9017132f5f` | `03603fa85a8116c1a070ed159230303596ff242fdbda06c7c1754abfba0fd76b` |
| `client.js`（实际加载） | `27d30a2f06f4dbd164df29cfa844f5f341484adcf5408f9f75a2d295559b4b12` | `5dbeba5d73755141c4c94b223a8325f4254e2b6200e3c6055df0b93092a8b309` |

14 个 attribution 文件在 A/B 之间全部不同；每轮断言 `versionDistinguishable=true`，并将本版本哈希与 manifest 对应项逐项比较。版本来源无法区分时校验器会拒绝该轮。

### 2.3 空白隔离、进程与监听端归属

- 每轮新建 `skylight-retest-round-*` 临时 home，启动前 `readdirSync` 断言为空；Host 发现目录、`SKYLIGHT_HOME`、Electron appData/userData、SSH/日志/端口目录均在该临时目录内；轮末删除并记录 `homeGuard.removed=true`。
- Host 以 `electron.exe scripts/runtime-main-retest/fixture.mjs` + `ELECTRON_RUN_AS_NODE=1` 启动；壳以 `electron.exe shell-launch.mjs --user-data-dir=<临时>/ud --remote-debugging-port=<临时端口>` 启动。每轮 `Get-CimInstance` 记录完整进程树（5 个进程：Host、shell 浏览器、GPU、renderer、utility）及每个 PID 的 `ExecutablePath`、`CommandLine`、父 PID。
- 监听端口归属由 `Get-NetTCPConnection -State Listen` 核对：Host 的 `/rpc`、`/mcp` 端口 OwningProcess = Host PID；调试端口 OwningProcess = shell PID；6 轮均通过。
- 窗口每轮均为 outer 1296×828、inner 1280×820、`visibilityState=visible`、`hasFocus=true`；控制器与渲染层时钟偏差 0.5–1.5ms。没有 `--dev`，没有增加 Chromium 性能开关。

### 2.4 注入点与绕过环节（诚实清单）

- 注入点 1：`Device` 传输对象。真实 `SerialSession` 只把 `onData/pauseReading/resumeReading/close` 等接口换成模拟实现；Device 由 fixture 的 `feed()` 交付 80 字节行。
- 注入点 2：`withFlashSuspended` 内的 11 条 `SIMULATED 0..100%` 输出。挂起/恢复、会话状态、日志写入、前端反馈都是真实产品链路；没有调用 `serial.flash`/esptool。
- 绕过环节：端口目录返回空（不枚举真实串口）；launcher/storage migration 传入 `null`；`acquire` 注入 `{ok:true,mode:'benchmark-isolated'}` 取得隔离锁资格。除此之外 `createMainHost`、`createHostServices`、HTTP/WS、MCP tools/call、项目令牌校验、文本/raw 归档、前端 `client-src`/`client.js` 均为冻结快照源码。
- 没有直接把期望结果写进响应、DOM 或归档；所有观测都来自真实 WS 帧、MCP 返回、归档读回与 MutationObserver。

## 3　运行顺序、环境与噪声

| 轮 | 版本 | 开始–结束（UTC） | 墙钟 | Host ready ms | 冷启动挂载 ms | 窗口复开 ms | 烧录模拟 ms | 轮前/轮后整机 CPU% |
|---|---|---|---:|---:|---:|---:|---:|---:|
| 1 | A | 00:07:21.934–00:08:18.383 | 56.1s | 377.09 | 1032.08 | 933.32 | 343.81 | 8/11 |
| 2 | B | 00:08:18.407–00:09:15.331 | 56.6s | 418.55 | 793.54 | 885.19 | 339.04 | 19/21 |
| 3 | B | 00:09:15.349–00:10:13.984 | 58.4s | 403.27 | 1060.34 | 889.72 | 353.92 | 16/21 |
| 4 | A | 00:10:14.000–00:11:23.319 | 69.0s | 416.06 | 1234.34 | 1218.28 | 332.66 | 24/18 |
| 5 | A | 00:11:23.352–00:12:22.670 | 59.0s | 466.04 | 1012.48 | 1157.48 | 336.74 | 36/17 |
| 6 | B | 00:12:22.687–00:13:20.524 | 57.5s | 416.06 | 1044.53 | 1171.94 | 348.59 | 11/13 |

- 顺序严格为 A→B→B→A→A→B（配对 1 AB、配对 2 BA、配对 3 AB），上一轮结束到下一轮开始间隔 16–33ms；无并行、无重叠。6 轮一次通过，`attempts=6`、`invalidRounds=0`；因此没有重跑轮次需要剔除。
- 机器并非独占：轮前/轮后整机 CPU 8–36%，其他工作区/进程仍在运行；未固定频率或亲和性。表中已保留逐轮值，未用轮前后快照校正阶段内争用。
- 同一时钟域：注入时间与 WS 收到时间都在控制器 `Date.now()`；DOM 时间在渲染层 `Date.now()`，每轮实测偏差 0.5–1.5ms；MCP RTT 用 `performance.now()`。Windows 计时分辨率约 1ms。
- 测量开销：CDP 附着/资源摘要、PowerShell 进程采样、额外 WS 消费者、DOM MutationObserver、归档分页读回、截图（全部计时结束后才拍）都在产品树之外；控制器进程不计入 Host/整树内存与 CPU。进程采样发生在每段开始/结束，不在注入循环内。

## 4　完整性断言与行为证据

### 4.1 每轮完整性

| 轮 | WS 序列 | MCP 序列 | WS 丢失/重复 | MCP 丢失/重复 | DOM 样本（6 段） | 归档记录 | 归档 B 行 | bad | raw 字节 | accepted/persisted/durable |
|---|---|---|---|---|---:|---:|---:|---:|---:|---:|
| 1 A | 精确 | 精确 | 0/0 | 0/0 | 1000/32/64/64/200/100 | 8313 | 8300 | 0 | 664000 | 8313/8313/8313 |
| 2 B | 精确 | 精确 | 0/0 | 0/0 | 1000/29/58/58/200/100 | 8313 | 8300 | 0 | 664000 | 8313/8313/8313 |
| 3 B | 精确 | 精确 | 0/0 | 0/0 | 1000/29/58/58/200/100 | 8313 | 8300 | 0 | 664000 | 8313/8313/8313 |
| 4 A | 精确 | 精确 | 0/0 | 0/0 | 1000/32/64/64/200/100 | 8313 | 8300 | 0 | 664000 | 8313/8313/8213 |
| 5 A | 精确 | 精确 | 0/0 | 0/0 | 1000/32/64/64/200/100 | 8313 | 8300 | 0 | 664000 | 8313/8313/8213 |
| 6 B | 精确 | 精确 | 0/0 | 0/0 | 1000/29/58/58/200/100 | 8313 | 8300 | 0 | 664000 | 8313/8313/8313 |

- “精确”指原始 `receivedIds`/`mcpIds` 与 `[first, first+count)` 逐项相等；不是只信任预计算字段。校验器会从原始数组重算缺失、重复、乱序。
- WS/MCP 文本逐行与 `B%08d + 空格 + 68×x` 比较，内容哈希与期望哈希相等；归档按 ndjson 解析出 `{t,s,x}` 后逐行校验，8300 个 B 行内容一致。
- 归档 8313 = 8300 rx + 11 flash + 2 sys（模拟烧录开始/恢复工作流），`badRecords=0`；分页读回按 `nextOffsetBytes` 推进，不假设单页容量。
- 原始字节 `streamBytes=persistedBytes=664000`、`lostBytes=0`、`lostChunks=0`；这不等于 raw 已 fsync。
- B 在突发/Agent 停读/观察端停读段的 DOM 叶节点观测数稳定为 29/58/58，A 为 32/64/64；这是布局合并/采样到的中间布局数差异，六段末行均在 DOM 观测中出现，不能解释为显示丢失（虚拟列表也不要求全部行同时可见）。

### 4.2 主动停读、重连与烧录

| 场景 | 真实观测（6 轮范围/值） |
|---|---|
| Agent 停读 | 计划 1200ms，实际停读 1203–1214ms；期间 3000 行全部注入；恢复后 29–50ms 发出首次 MCP 读；cursor 2001→5001；每轮 2 次计时 MCP 调用。前端/观察 WS 不受影响。 |
| 观察端停读 | 计划 1200ms，首个恢复后 WS 帧在 1203–1216ms；暂停期间真实前端 DOM 观测数从 0 增至 29–64；恢复后 WS 收到全部 3000 行；WS P50 1200–1213ms。该字段只证明观察 socket 被暂停，不证明渲染进程卡顿。 |
| Agent 重连 | 每轮在段前销毁 HTTP Agent、重新 `/client/register` 换发项目令牌、新建 TCP 连接；cursor 8001（下一行 id=8000）保持不变；重连后首条 id=8000，cursorAfter=8201；旧/新本地端口均记录，连接确为新建。保留同一 sessionId，不是整个 Agent 进程重启。 |
| 模拟烧录恢复 | `withFlashSuspended` 真实挂起：状态 connected→flashing（0/50/100% 时采样）→connected；11 条 `SIMULATED 0..100%` 写入日志并在前端 `innerText` 出现；归档 11 条 flash 记录；恢复后首条输入 id=8200，后续 100 行完整。未调用真实 `serial.flash`/esptool。 |

> 说明：冻结夹具中的 `stopRead.actualPauseMs` 字段实际记录的是 feed 完成到调度恢复之间的时间（79–122ms），命名有误；上表的实际停读时间是用 `scheduledResumeAt` 之后首个 WS 帧时间反推的，二者都以原始时间戳为准。套件版已修正该字段，不影响本报告结论。

### 4.3 收尾与排空

- 正常关闭：先取 Host 侧统计，再 `dispose()`，等待 Host 退出码 0、进程消失；6 轮 `drainTimedOut=false`，关闭后 `accepted=persisted=durable=8313`。
- A 第 4/5 轮阶段末 durable=8213，说明检查点时最后 100 行尚未 fsync；关闭排空后为 8313，不能把 8213 当丢失，也不能把 8313 当断电安全。
- ce1a8b4 的 `getPersistenceStats()` 没有 `durabilityLag`/`inFlightBytes` 字段（A 轮为 `undefined`，只能标未知）；f1630e0 有这两个字段，B 轮突发/重连段可见 116000/232/1160 字节在途和 364–452ms 的 durability lag。A/B 的持久化可观测粒度因此不完全相同。

## 5　A/B 对照

### 5.1 判定规则

每版 3 轮，给出中位数 [min,max]（n=3）。配对差 = B−A（同一配对内）。判定顺序：

1. 三对配对差方向不一致 → **证据不足（方向不一致）**；
2. |配对差中位| ≤ 测量分辨率（Date.now 计时 1ms、MCP RTT 0.1ms、内存 0.01MiB、CPU 0.05 个百分点）→ **持平（测量分辨率内）**；
3. 两组范围重叠且 |配对差中位| ≤ max(组内范围)/2 → **持平（差值在噪声内）**；
4. 两组范围重叠但差值更大 → **证据不足（范围重叠）**；
5. 两组范围不重叠且方向一致 → **改善 / 退化**（按指标方向）。

表中「配对差中位」是 3 个配对差（B−A）的中位数；「变化率」= 配对差中位 / A 中位。组中位差（B 中位 − A 中位）可能与之不同，正文会分别注明。

78 项指标分布：改善 5、退化 4、持平（分辨率内）9、持平（噪声内）5、证据不足（方向不一致）51、证据不足（范围重叠）4、样本不足 0、配对缺失 0。基准为 0 时不计算百分比。

## 启动与恢复

| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| hostReadyMs | 416.06 [377.09, 466.04] (n=3) | 416.06 [403.27, 418.55] (n=3) | -12.79 ms | -3.1% | 证据不足（方向不一致） |
| frontendColdMs | 1032.08 [1012.48, 1234.34] (n=3) | 1044.53 [793.54, 1060.34] (n=3) | -174.00 ms | -16.9% | 证据不足（方向不一致） |
| frontendReadyColdMs | 1198.32 [1158.72, 1266.69] (n=3) | 1179.60 [938.12, 1198.12] (n=3) | -87.09 ms | -7.3% | 证据不足（方向不一致） |
| frontendWarmMs | 1157.48 [933.32, 1218.28] (n=3) | 889.72 [885.19, 1171.94] (n=3) | -48.13 ms | -4.2% | 证据不足（方向不一致） |
| frontendReadyWarmMs | 1372.91 [1110.98, 1383.76] (n=3) | 1078.03 [1028.37, 1311.42] (n=3) | -82.61 ms | -6.0% | 持平（差值在噪声内） |
| flashMs | 336.74 [332.66, 343.81] (n=3) | 348.59 [339.04, 353.92] (n=3) | 11.86 ms | 3.5% | 证据不足（方向不一致） |

## 六场景

### 持续并读
| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| 吞吐 B/s | 7126.95 [7050.94, 7378.71] (n=3) | 7417.71 [7337.43, 7419.77] (n=3) | 210.48 B/s | 3.0% | 证据不足（范围重叠） |
| WS P50 ms | 32.00 [31.00, 32.00] (n=3) | 32.00 [31.00, 32.00] (n=3) | 0.00 ms | 0.0% | 持平（测量分辨率内） |
| WS P95 ms | 47.00 [47.00, 47.00] (n=3) | 47.00 [47.00, 47.00] (n=3) | 0.00 ms | 0.0% | 持平（测量分辨率内） |
| MCP P50 ms | 2.93 [2.93, 3.53] (n=3) | 3.36 [3.30, 3.49] (n=3) | 0.37 ms | 12.7% | 证据不足（方向不一致） |
| MCP P95 ms | 6.39 [5.54, 7.28] (n=3) | 6.41 [6.29, 7.37] (n=3) | 0.08 ms | 1.3% | 持平（测量分辨率内） |
| DOM P50 ms | 71.00 [71.00, 72.00] (n=3) | 71.00 [70.00, 71.00] (n=3) | -1.00 ms | -1.4% | 证据不足（方向不一致） |
| DOM P95 ms | 144.00 [144.00, 145.00] (n=3) | 144.00 [143.00, 144.00] (n=3) | -1.00 ms | -0.7% | 持平（测量分辨率内） |

### 突发并读
| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| 吞吐 B/s | 1818181.82 [1454545.45, 1860465.12] (n=3) | 1777777.78 [1632653.06, 2666666.67] (n=3) | -40404.04 B/s | -2.2% | 证据不足（方向不一致） |
| WS P50 ms | 40.00 [39.00, 48.00] (n=3) | 41.00 [24.00, 45.00] (n=3) | 1.00 ms | 2.5% | 证据不足（方向不一致） |
| WS P95 ms | 41.00 [40.00, 51.00] (n=3) | 43.00 [27.00, 47.00] (n=3) | 2.00 ms | 4.9% | 证据不足（方向不一致） |
| MCP P50 ms | 2.87 [2.73, 3.10] (n=3) | 2.31 [2.23, 2.64] (n=3) | -0.51 ms | -17.6% | 改善 |
| MCP P95 ms | 16.82 [15.56, 18.56] (n=3) | 17.44 [16.36, 19.72] (n=3) | 0.81 ms | 4.8% | 持平（差值在噪声内） |
| DOM P50 ms | 44.00 [43.00, 54.00] (n=3) | 45.00 [25.00, 59.00] (n=3) | 1.00 ms | 2.3% | 证据不足（方向不一致） |
| DOM P95 ms | 45.00 [43.00, 54.00] (n=3) | 45.00 [25.00, 59.00] (n=3) | 0.00 ms | 0.0% | 证据不足（方向不一致） |

### Agent 停读
| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| 吞吐 B/s | 6153846.15 [5454545.45, 6315789.47] (n=3) | 6857142.86 [6153846.15, 7058823.53] (n=3) | 703296.70 B/s | 11.4% | 证据不足（方向不一致） |
| WS P50 ms | 16.00 [14.00, 19.00] (n=3) | 14.00 [12.00, 16.00] (n=3) | -2.00 ms | -12.5% | 持平（差值在噪声内） |
| WS P95 ms | 19.00 [18.00, 22.00] (n=3) | 17.00 [16.00, 18.00] (n=3) | -1.00 ms | -5.3% | 持平（测量分辨率内） |
| MCP P50 ms | 4.60 [3.93, 4.93] (n=3) | 5.40 [2.58, 5.87] (n=3) | 0.48 ms | 10.4% | 证据不足（方向不一致） |
| MCP P95 ms | 21.62 [21.38, 25.74] (n=3) | 24.13 [22.17, 38.12] (n=3) | 2.51 ms | 11.6% | 持平（差值在噪声内） |
| DOM P50 ms | 25.00 [24.00, 29.00] (n=3) | 17.00 [17.00, 17.00] (n=3) | -8.00 ms | -32.0% | 改善 |
| DOM P95 ms | 133.00 [129.00, 145.00] (n=3) | 133.00 [130.00, 138.00] (n=3) | 0.00 ms | 0.0% | 证据不足（方向不一致） |

### 观察端停读
| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| 吞吐 B/s | 196238.76 [195758.56, 196882.69] (n=3) | 196882.69 [196238.76, 198183.32] (n=3) | 0.00 B/s | 0.0% | 证据不足（方向不一致） |
| WS P50 ms | 1208.00 [1198.00, 1213.00] (n=3) | 1205.00 [1200.00, 1210.00] (n=3) | -3.00 ms | -0.2% | 证据不足（方向不一致） |
| WS P95 ms | 1214.00 [1210.00, 1216.00] (n=3) | 1213.00 [1204.00, 1216.00] (n=3) | 2.00 ms | 0.2% | 证据不足（方向不一致） |
| MCP P50 ms | 9.48 [8.75, 12.90] (n=3) | 12.33 [9.32, 17.61] (n=3) | 3.58 ms | 37.7% | 证据不足（方向不一致） |
| MCP P95 ms | 42.26 [32.29, 70.72] (n=3) | 43.33 [38.39, 48.09] (n=3) | 1.07 ms | 2.5% | 证据不足（方向不一致） |
| DOM P50 ms | 17.00 [16.00, 20.00] (n=3) | 15.00 [14.00, 18.00] (n=3) | -2.00 ms | -11.8% | 证据不足（方向不一致） |
| DOM P95 ms | 144.00 [77.00, 160.00] (n=3) | 119.00 [46.00, 142.00] (n=3) | -2.00 ms | -1.4% | 证据不足（方向不一致） |

### Agent 重连
| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| 吞吐 B/s | 7901.23 [7561.44, 7944.39] (n=3) | 7748.18 [7424.59, 7801.07] (n=3) | -100.16 B/s | -1.3% | 证据不足（方向不一致） |
| WS P50 ms | 32.00 [32.00, 32.00] (n=3) | 32.00 [32.00, 32.00] (n=3) | 0.00 ms | 0.0% | 持平（测量分辨率内） |
| WS P95 ms | 46.00 [45.00, 46.00] (n=3) | 46.00 [46.00, 46.00] (n=3) | 0.00 ms | 0.0% | 证据不足（方向不一致） |
| MCP P50 ms | 4.91 [4.57, 5.37] (n=3) | 5.84 [4.52, 6.34] (n=3) | 0.93 ms | 18.9% | 证据不足（方向不一致） |
| MCP P95 ms | 8.36 [7.54, 9.89] (n=3) | 10.92 [8.03, 12.00] (n=3) | 2.11 ms | 25.2% | 证据不足（范围重叠） |
| DOM P50 ms | 73.00 [72.00, 75.00] (n=3) | 74.00 [73.00, 77.00] (n=3) | 1.00 ms | 1.4% | 持平（测量分辨率内） |
| DOM P95 ms | 146.00 [144.00, 147.00] (n=3) | 145.00 [144.00, 148.00] (n=3) | 0.00 ms | 0.0% | 证据不足（方向不一致） |

### 模拟烧录恢复
| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| 吞吐 B/s | 7928.64 [7561.44, 7976.07] (n=3) | 7820.14 [7729.47, 8273.01] (n=3) | 168.03 B/s | 2.1% | 证据不足（方向不一致） |
| WS P50 ms | 33.00 [32.00, 33.00] (n=3) | 32.00 [31.00, 32.00] (n=3) | -1.00 ms | -3.0% | 持平（测量分辨率内） |
| WS P95 ms | 46.00 [45.00, 48.00] (n=3) | 46.00 [45.00, 46.00] (n=3) | 0.00 ms | 0.0% | 证据不足（方向不一致） |
| MCP P50 ms | 5.12 [4.60, 8.37] (n=3) | 5.83 [5.73, 7.24] (n=3) | 0.61 ms | 12.0% | 证据不足（方向不一致） |
| MCP P95 ms | 9.82 [8.62, 15.69] (n=3) | 11.55 [10.76, 16.86] (n=3) | 1.73 ms | 17.6% | 证据不足（方向不一致） |
| DOM P50 ms | 73.00 [72.00, 103.00] (n=3) | 70.00 [69.00, 71.00] (n=3) | -3.00 ms | -4.1% | 改善 |
| DOM P95 ms | 146.00 [142.00, 172.00] (n=3) | 144.00 [142.00, 146.00] (n=3) | 0.00 ms | 0.0% | 证据不足（方向不一致） |

## 内存（阶段末私有内存）

| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| idle-end.runtimeMiB | 93.46 [93.05, 94.16] (n=3) | 88.88 [88.56, 89.98] (n=3) | -4.49 MiB | -4.8% | 改善 |
| idle-end.treeMiB | 340.39 [339.54, 345.69] (n=3) | 426.95 [424.34, 429.63] (n=3) | 83.95 MiB | 24.7% | 退化 |
| sustained-concurrent.runtimeMiB | 93.62 [92.52, 97.83] (n=3) | 94.30 [93.94, 95.13] (n=3) | 0.32 MiB | 0.3% | 证据不足（方向不一致） |
| sustained-concurrent.treeMiB | 554.52 [551.07, 556.07] (n=3) | 566.03 [562.38, 568.41] (n=3) | 12.34 MiB | 2.2% | 退化 |
| burst-concurrent.runtimeMiB | 96.57 [95.50, 99.73] (n=3) | 96.49 [96.00, 97.07] (n=3) | -0.58 MiB | -0.6% | 证据不足（方向不一致） |
| burst-concurrent.treeMiB | 569.36 [567.86, 572.30] (n=3) | 568.86 [564.64, 572.46] (n=3) | 0.16 MiB | 0.0% | 证据不足（方向不一致） |
| slow-agent.runtimeMiB | 104.93 [100.76, 105.11] (n=3) | 100.03 [99.30, 100.67] (n=3) | -4.25 MiB | -4.1% | 改善 |
| slow-agent.treeMiB | 579.87 [578.85, 584.00] (n=3) | 583.47 [582.27, 592.35] (n=3) | 4.62 MiB | 0.8% | 持平（差值在噪声内） |
| slow-websocket.runtimeMiB | 108.33 [105.11, 112.00] (n=3) | 105.61 [104.54, 106.09] (n=3) | -2.24 MiB | -2.1% | 证据不足（方向不一致） |
| slow-websocket.treeMiB | 596.36 [595.50, 603.79] (n=3) | 615.50 [576.04, 617.18] (n=3) | 19.14 MiB | 3.2% | 证据不足（方向不一致） |
| agent-reconnect.runtimeMiB | 110.60 [107.75, 125.48] (n=3) | 110.30 [99.80, 110.55] (n=3) | -10.80 MiB | -9.8% | 证据不足（方向不一致） |
| agent-reconnect.treeMiB | 610.34 [585.52, 611.06] (n=3) | 617.99 [608.84, 641.32] (n=3) | 23.32 MiB | 3.8% | 证据不足（范围重叠） |
| flash-recovery.runtimeMiB | 111.08 [108.09, 126.44] (n=3) | 111.05 [101.76, 111.27] (n=3) | -9.32 MiB | -8.4% | 证据不足（方向不一致） |
| flash-recovery.treeMiB | 633.89 [613.41, 637.01] (n=3) | 629.95 [619.31, 647.98] (n=3) | 5.90 MiB | 0.9% | 证据不足（方向不一致） |
| warm-frontend.runtimeMiB | 116.34 [115.31, 137.64] (n=3) | 118.57 [109.35, 118.83] (n=3) | -6.99 MiB | -6.0% | 证据不足（方向不一致） |
| warm-frontend.treeMiB | 490.39 [488.48, 521.75] (n=3) | 496.75 [487.77, 497.42] (n=3) | -0.71 MiB | -0.1% | 证据不足（方向不一致） |

## CPU（单逻辑核百分比）

| 指标 | A 中位 [min,max] (n) | B 中位 [min,max] (n) | 配对差中位 | 变化率 | 判定 |
|---|---:|---:|---:|---:|---|
| idle.runtimePercent | 0.00 [0.00, 0.00] (n=3) | 0.00 [0.00, 0.00] (n=3) | 0.00 % one core | — | 持平（测量分辨率内） |
| idle.treePercent | 1.33 [0.37, 1.42] (n=3) | 0.00 [0.00, 0.37] (n=3) | -1.05 % one core | -78.9% | 证据不足（范围重叠） |
| sustained-concurrent.runtimePercent | 12.44 [9.41, 14.06] (n=3) | 11.08 [7.61, 11.25] (n=3) | -1.36 % one core | -10.9% | 证据不足（方向不一致） |
| sustained-concurrent.treePercent | 33.18 [32.71, 42.05] (n=3) | 37.97 [35.75, 39.83] (n=3) | 4.80 % one core | 14.5% | 证据不足（方向不一致） |
| burst-concurrent.runtimePercent | 0.97 [0.90, 3.48] (n=3) | 2.90 [1.96, 3.78] (n=3) | 1.00 % one core | 103.3% | 证据不足（方向不一致） |
| burst-concurrent.treePercent | 6.29 [3.86, 7.83] (n=3) | 14.48 [8.50, 25.52] (n=3) | 6.65 % one core | 105.6% | 退化 |
| slow-agent.runtimePercent | 2.14 [2.00, 5.78] (n=3) | 5.35 [3.83, 6.45] (n=3) | 3.35 % one core | 156.2% | 证据不足（方向不一致） |
| slow-agent.treePercent | 14.50 [13.94, 17.85] (n=3) | 14.52 [11.23, 15.86] (n=3) | -1.99 % one core | -13.7% | 证据不足（方向不一致） |
| slow-websocket.runtimePercent | 3.15 [2.10, 3.51] (n=3) | 4.55 [2.63, 4.83] (n=3) | 1.40 % one core | 44.5% | 证据不足（方向不一致） |
| slow-websocket.treePercent | 6.82 [6.29, 10.52] (n=3) | 15.94 [11.63, 17.33] (n=3) | 6.81 % one core | 99.8% | 退化 |
| agent-reconnect.runtimePercent | 9.32 [6.91, 11.02] (n=3) | 10.28 [7.13, 12.20] (n=3) | 2.89 % one core | 31.0% | 证据不足（方向不一致） |
| agent-reconnect.treePercent | 26.79 [16.84, 27.34] (n=3) | 27.28 [25.18, 36.61] (n=3) | 9.82 % one core | 36.7% | 证据不足（方向不一致） |
| flash-recovery.runtimePercent | 9.27 [6.66, 9.92] (n=3) | 12.12 [7.15, 13.46] (n=3) | 2.20 % one core | 23.7% | 证据不足（方向不一致） |
| flash-recovery.treePercent | 20.43 [18.77, 33.28] (n=3) | 27.00 [17.05, 32.44] (n=3) | 6.57 % one core | 32.2% | 证据不足（方向不一致） |



### 5.2 结论性读数

- **空闲整树内存**是最稳定的退化信号：中位 A 340.39 [339.54, 345.69] MiB → B 426.95 [424.34, 429.63] MiB（中位差 +86.56 MiB，+25.4%；配对差中位 +83.95 MiB，+24.7%）；三对配对差 +83.9/+87.4/+83.9 MiB，方向一致、范围不重叠。逐进程定位到 GPU 进程（A 105.2/105.4/106.0 → B 193.2/191.4/193.2 MiB），Host 自身中位 93.46 → 88.88 MiB（中位差 -4.59 MiB，配对差中位 -4.49 MiB，改善），渲染器与壳的差异不足以解释总量。该结论只说明“空闲时 B 的完整产品树私有内存更高”，不等于渲染/吞吐更慢。
- **持续并读整树内存**中位 A 554.52 → B 566.03 MiB（中位差 +11.51 MiB，+2.1%；配对差中位 +12.34 MiB，+2.2%），范围不重叠；GPU 约 +10 MiB、renderer 约 +4 MiB，Host/壳小幅下降。幅度远小于空闲增量。
- **突发段 CPU**：整树 6.29 → 14.48 个百分点；该段输入在几十毫秒内完成，PowerShell 累计 CPU 秒的窗口很短，单轮 B 还有 25.5 的离群值，因此只记录不据此下结论。**观察端停读段 CPU**：6.82 → 15.94 个百分点，窗口 1.2s、三对同向且范围不重叠，可作为“该人为暂停阶段 B 的整树 CPU 更高”的观察；不能外推到正常读路径。
- **延迟/吞吐**：持续并读吞吐 B 中位高 3.0%，但两组范围重叠（判定证据不足）；WS P50/P95 两版均为 32/47ms；持续 MCP P50 2.93→3.36ms 方向不一致、P95 6.39→6.41ms 持平；持续 DOM P50/P95 71/144 vs 71/144。突发 MCP P50 2.87→2.31ms 判改善，但每轮只有 2 个计时样本，不能当尾延迟结论。Agent 重连 MCP P95 8.36→10.92ms 判证据不足（范围重叠）。观察端停读的 WS P50≈1205–1208ms 是人为暂停，不是正常延迟。
- **启动/复开**：Host ready 两版中位均为 416.06ms；冷挂载中位 A 1032.08、B 1044.53ms，暖复开 A 1157.48、B 889.72ms，但三对配对差方向不一致（B 的冷/暖各有一个明显更低的值，A 第 4 轮冷/暖都超过 1.2s），只能判证据不足。烧录模拟 336.74 vs 348.59ms，方向不一致、幅度在噪声内。
- **小幅改善（弱证据）**：Agent 停读段 DOM P50 25→17ms、模拟烧录恢复段 DOM P50 73→70ms、Host 运行内存配对差中位空闲 -4.49MiB（中位差 -4.59）/停读段 -4.25MiB（中位差 -4.90）；组内范围不重叠，但 DOM 只有 1ms 分辨率，且这些不是端到端吞吐指标。

## 6　负例自检（校验器可检出性）

在已完成的脱敏轮次副本上制造 6 个负例；`validate.mjs` 必须拒绝，原件必须通过。完整副本在 `negatives/cases.tar.gz`，逐项退出码与失败码在 `negatives/results.json`。

| 负例 | 做法 | 期望失败码 | 实际退出码 | 是否拒绝 |
|---|---|---|---:|---|
| empty-object | 用 `{}` 替换整轮 | schema 等 | 1 | 是 |
| empty-scenarios | 清空 scenarios/samples | scenario-count | 1 | 是 |
| delete-one-line | 从原始 `receivedIds`/`receivedTexts` 删一行，保留预计算字段 | ws-raw-sequence | 1 | 是 |
| duplicate-one-line | 在原始 `mcpIds` 重复一行，保留预计算字段 | mcp-raw-sequence | 1 | 是 |
| strip-dom | 清空 `domEvents` 与 DOM 分位 | dom-empty | 1 | 是 |
| swap-source-b-to-a | 把 B 轮的 commit/tree/archive/loadedHashes/前端资源哈希整体替换为 A，数据仍是 B | commit-mismatch / host-loaded-hash-mismatch | 1 | 是 |

原件复核：第 1 轮 A 与第 2 轮 B 在负例生成后再次校验，均 exit 0 / ok=true。负例只验证校验程序，不替代真实运行；校验器从原始数组重新计算，不信任预先算好的 `wsIds`/`mcpIdIntegrity`/`domLatency` 字段。

## 7　独立复算

`recompute.mjs` 不读取 summary 作为输入，从逐轮原始 JSON 重算：

- 配对 1：A(round-01-A) 持续段 DOM P95 = 144ms（n=1000，报告值 144），B(round-02-B) = 143ms（n=1000，报告值 143）；P50 也逐项相等；A/B 组中位均为 144ms。
- 配对 1 整树私有内存（持续段）：A(round-01-A) **554.52 MiB**、B(round-02-B) **562.38 MiB**（配对差 +7.86 MiB）。
- 组中位（3 轮中位数）：A **554.52 MiB**、B **566.03 MiB**（中位差 +11.51 MiB，+2.1%；配对差中位 +12.34 MiB，+2.2%）；与 `summary.json` 完全一致（554.515625 / 566.02734375 MiB）。
- 序列完整性：A/B 的持续段 receivedIds、mcpIds 与归档 8300 个 `bLineIds` 全部精确相等；6 轮全部通过。
- 复核者可在任意机器上对任意一对运行：
  `node scripts/runtime-main-retest/recompute.mjs --evidence <证据目录> --pair 1`
  或套件版 `node scripts/runtime-perf/recompute.mjs --evidence <证据目录> --pair 1 --profile formal`。
- 本报告给出的复算结果是执行方自检；**刘照鑫的独立复算应以其本人对原始产物的执行结果为准**，本报告不代替该结论。

## 8　不可比项、适配差异与采样开销

### 8.1 与 2026-12-17 旧基线的差异

旧基线报告（同机、ce1a8b4、正式组）与本轮 A 不是同一套控制器版本，不能把旧数字直接当作本轮 A 或与 B 比较。选取几项说明差异量级：

| 指标 | 旧正式组 A（2026-12-17） | 本轮 A（2026-12-18） |
|---|---:|---:|
| Host ready ms | 357.58 | 416.06 |
| 冷启动挂载 ms | 888.19 | 1032.08 |
| 窗口复开 ms | 1117.06 | 1157.48 |
| 持续 WS P50/P95 ms | 32/47 | 32/47 |
| 持续 MCP P50/P95 ms | 4.47/7.40 | 2.93/6.39 |
| 持续 DOM P50/P95 ms | 70/144 | 71/144 |
| 空闲 Runtime/整树 MiB | 92.11/338.24 | 93.46/340.39 |

原因：本轮 HTTP MCP 客户端改用 `node:http`（Host 每个响应后 `Connection: close`，每次调用新建 TCP；旧控制器用 `fetch`），新增 CDP 资源摘要、逐轮源码哈希、进程命令行/监听归属、更细的失败断言、归档 ndjson 解析与截图；机器负载/顺序也不同。旧报告明确“A 必须重跑”，本报告只使用本轮新采集的 A。

### 8.2 脚本适配差异（只改测试夹具，不改产品）

1. `prepare` 接受 `--commit/--label/--out/--node-modules`，导出两个独立只读快照；`.baseline-source.json` 增加 tree、archive commit id、14 个 attribution 哈希；`version-marker.json` 记录版本标记；关键文件与 `git cat-file blob` 逐字节对照。
2. `fixture` 启动时断言 label/commit/tree/archive 与实际加载文件哈希；输入行由配置生成；`feed` 返回注入起止与增量字节；`flash` 发送真实会话状态事件；`stats` 带出设备队列；`stop` 在 dispose 前后各取一次持久化水位。
3. `shell-launch` 记录入口 URL/SHA256、`client.js`/`window.html` 哈希、execPath/argv/appData/userData；仍只做路径隔离。
4. `run-round` 增加配置/profile、版本归属、空白 home 与监听端归属、进程树命令行、WS/MCP 文本哈希、归档 ndjson 解析、停读/重连/烧录细节、CDP+OS 截图、源码前后哈希、关闭排空与脱敏；`run-round` 的正式默认值与旧脚本一致。
5. `validate` 从原始数组重算并强制外部 label/round；`negatives` 生成 6 类负例；`recompute` 独立复算；`summarize` 用配对差+分辨率+范围重叠判定；`manifest` 出 SHA256 清单。
6. A/B 之间的前端/主机差异（106 个文件、26626 行新增）是整改处理本身，不是夹具差异；A/B 使用同一夹具、同一窗口、同一输入、同一 MCP 传输与同一归档策略。
7. 本机没有独占、没有停其他应用；未使用安装器/postinstall；`node_modules` 只读复用（`package-lock.json` 在 A/B 完全相同）。

### 8.3 采样开销

- WS 延迟是额外观察连接；DOM 是 MutationObserver 遍历叶节点；进程/CPU/内存是 PowerShell `Get-CimInstance`/`Get-Process` 采样；资源摘要与截图走 CDP；这些都不在产品树内，但会占用整机 CPU/IO，轮前后噪声已列。
- 阶段末采样不进入注入循环；`feed` 的 2ms 间隔由 Windows 调度决定，实际持续段吞吐约 7.0–7.4 KiB/s，不能当作 921600 baud 极限。
- 控制器、HTTP Agent、截图与 PowerShell 不计入 Host/整树内存或 CPU。

## 9　未验证与边界

- 未测：逐行前端接收时间、逐行 write/fsync P50/P95、raw 实际 fsync 完成计数、GPU 合成/屏幕像素真正显示的延迟、断电恢复、Host 崩溃重启与令牌撤销、真实烧录/真实设备、真实驱动溢出与硬件回压、超过 100000 行/32MiB 保留窗口的恢复、长时 soak、多项目并发。
- DOM 只证明非零布局高度的叶节点出现，可能含 overscan；虚拟列表不要求全部行同时可见，不能把 DOM 未出现当成显示丢行。
- 突发/停读/观察段每轮 MCP 只有 2 个计时样本，P50/P95 是单值/两值，不是尾延迟分布。
- CPU 是累计 CPU 秒差/墙钟差，100% = 一个逻辑核；突发段窗口几十毫秒，空闲段 CPU 约 0–1.4%，受 Windows 计时粒度影响；未计已退出短命进程。
- 内存是 `PrivateMemorySize64` 阶段末值，不是 RSS、JS heap 或峰值；GPU 进程的私有内存不等同显存占用。
- 观察端停读是额外 socket 主动暂停，不是渲染进程卡顿验证；Agent 停读是读循环主动延迟，不是正常网络延迟。
- ce1a8b4 缺 `durabilityLag`/`inFlightBytes`，A 的持久化滞后只能标未知；A 第 4/5 轮 durable=8213 未追平是检查点事实，不是丢失。
- 结论只适用于本机、本 Electron/Node、本窗口尺寸与本次六场景负载；换机器、换窗口、换采样工具或改配置后不可直接比较。

## 10　复跑方法

### 10.1 item 106 冻结夹具（本报告原始数据）

```powershell
# 1. 导出两个只读快照（Windows Node；复用现有 node_modules，不安装）
$A = node scripts/runtime-main-retest/prepare.mjs --commit ce1a8b4 --label A --out C:\Temp\retest-A
$B = node scripts/runtime-main-retest/prepare.mjs --commit f1630e0 --label B --out C:\Temp\retest-B

# 2. 同机串行 AB/BA/AB；失败轮自动保留并重跑
node scripts/runtime-main-retest/drive.mjs --snapshot-a $A --snapshot-b $B `
  --out deliverables/evidence/runtime-main-retest --attempts 3

# 3. 离线校验、汇总、负例、复算、清单
node scripts/runtime-main-retest/validate.mjs --evidence deliverables/evidence/runtime-main-retest `
  --manifest deliverables/evidence/runtime-main-retest/manifest.json
node scripts/runtime-main-retest/summarize.mjs --evidence deliverables/evidence/runtime-main-retest
node scripts/runtime-main-retest/negatives.mjs --evidence deliverables/evidence/runtime-main-retest `
  --manifest deliverables/evidence/runtime-main-retest/manifest.json
node scripts/runtime-main-retest/recompute.mjs --evidence deliverables/evidence/runtime-main-retest --pair 1
node scripts/runtime-main-retest/manifest.mjs --evidence deliverables/evidence/runtime-main-retest `
  --include deliverables/U-架构整改性能复测-报告.md
```

清理：每轮临时 home 由 `run-round` 自动删除；快照目录保留以便检查，可手动删除。不要对真实 `~/.dsh`、`%LOCALAPPDATA%\skylight` 或真实串口运行。

### 10.2 可复用套件（仓库正常入口）

```powershell
# 冒烟：1 对 AB、每轮 330 行；只验证链路/归属/校验器，不能当正式数据
node scripts/runtime-perf/run.mjs --profile smoke

# 正式：3 对 AB/BA/AB、每版 3 轮、每轮 8300 行（约 6–9 分钟）
node scripts/runtime-perf/run.mjs --profile formal

# 已指定快照/干净检出
node scripts/runtime-perf/run.mjs --profile smoke `
  --snapshot-a C:\Temp\snapshot-A --snapshot-b C:\Temp\snapshot-B `
  --node-modules C:\path\to\node_modules --out deliverables/evidence/runtime-perf/smoke
```

离线入口：`validate.mjs`、`summarize.mjs`、`negatives.mjs`、`recompute.mjs`、`report.mjs`、`manifest.mjs`，参数见 `scripts/runtime-perf/README.md`。退出码 0=全部有效/通过，1=有无效轮或离线步骤失败，2=参数/依赖错误；失败轮保留在 `attempts/`。

### 10.3 干净检出验收（本轮已完成）

- 从 main 仓库 `git clone --branch perf-retest` 到 `C:\Users\Administrator\AppData\Local\Temp\skylight-perf-clean`（完整对象克隆，不依赖 tigerfish 工作区或历史分支）。
- 检出提交 `59551924a7dc59c2705c725a2c7d2d9775db69ec`；用 `--node-modules` 指向已有只读依赖，套件在干净检出内建 junction，未运行 npm install/postinstall。
- `run.mjs --profile smoke` 约 1 分 33 秒完成，2 轮 A/B 有效；`validate`、`summarize`、`negatives`、`recompute`、`report`、`manifest` 六步全部 exit 0。冒烟校验/负例/复算均 ok=true，配置/工具指纹 `aba6b8c6119923091cd38645786b0507fca100ce93c8ab8bf15b1ed990272e29`。
- 同一干净检出对既有正式原始数据做只读离线复算与校验：`recompute --pair 1` 与 `validate --profile formal` 均 exit 0，未重跑 6 轮压测。
- 产物：`deliverables/evidence/runtime-perf/smoke/`、`deliverables/evidence/runtime-perf/clean-checkout.json`。

## 11　交付物与索引

- 报告：`deliverables/U-架构整改性能复测-报告.md`
- 原始证据：`deliverables/evidence/runtime-main-retest/`
  - `manifest.json`、`environment.json`、`run-order.json`、`snapshots/`
  - `rounds/round-01-A/` … `round-06-B/`（逐轮 `round.json`、CDP/OS 截图、host-stderr.log）
  - `summary.json`、`compare.json`、`compare.md`
  - `validation.json`、`negatives/results.json` + `negatives/cases.tar.gz`
  - `recompute.json`
  - `sha256-manifest.json`（逐文件 SHA256，包含本报告）
- 可复用套件：`scripts/runtime-perf/`（配置、run、validate、summarize、negatives、recompute、report、manifest、中文 README）
- 冻结夹具：`scripts/runtime-main-retest/`（实际测量所用，SHA256 记录在 `manifest.json`）
- 干净检出验收：`deliverables/evidence/runtime-perf/`
- 分支：`perf-retest`；代码/证据提交 `59551924a7dc59c2705c725a2c7d2d9775db69ec`；最终 HEAD 见交回消息。
