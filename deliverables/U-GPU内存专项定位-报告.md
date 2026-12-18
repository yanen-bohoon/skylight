# GPU 内存专项定位报告（明窗 Skylight 0.4.0）

- 诊断对象：A = `ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40`（整改前）；B = `f1630e0252bc4f6054f33adf46f40b464a3259e3`（阶段 0–4 收口，即当前产品代码）。
- 当前版本核对：交付时 main `e661d9998eb45e593ea389b88d03a8a7698dcf1f`；`git diff f1630e0..HEAD -- app host mcp shell client-src package.json package-lock.json` 为空，`version-check.json` 记录 `productTreeEqual=true`。因此本报告的“当前版本”就是 B 快照。
- 执行环境：Windows 10.0.19044，AMD Ryzen Threadripper 1950X（16C/32T），31.88 GiB；Electron `44.12.2`（Chromium/Node 版本见 `run.json`），控制器 Node `24.15.0`；ANGLE D3D11 / AMD Radeon R5 430 `27.20.11044.3005`。
- 诊断时间：2026-12-18（UTC 02:25 起，串行；blank-r1/r2 因 ENOSPC 截断于 UTC 03:16–03:17 同配置重跑）。只改测试夹具与可写快照副本；未改产品代码/测试、未安装或替换 Skylight、未操作真实串口/SSH/凭据/`~/.dsh`/`%LOCALAPPDATA%\skylight`/`%APPDATA%\Skylight`。

> 结论先行：
> 1. **当前窗口 193 MiB** 的核心是 **GPU 光栅化资源**，不是 JS 堆或泄漏。按 GPU 私有口径分解为：空白窗口基线 **40.0 MiB** + 基础 Skylight UI **67.3 MiB** + 新增设备状态摘要卡首次绘制 **86.1 MiB** = **193.4 MiB**（已加满，不是在这之外还有第六项）。按显存账，三者对应专用显存 11.1 + 25.7 + 85.7 = 122.5 MiB、共享 18.3 MiB；余 **52.7 MiB** 是这 193.4 内部“私有提交 vs 专用+共享显存（122.5+18.3）”的核算差（GPU 进程自身私有堆/ANGLE/D3D11 运行时，计数器无法进一步拆分，标“未解释”），已包含在 193.4 内。
> 2. **193 → 260（两轮 266.6/254.5，中位 260.5）** 的增量约 **+67.1 MiB**：会话行 **+10.1**（7.0–13.2）、日志视口 **+57.1**（47.9–66.2）；其中约 **+62.5 MiB 是专用显存**，其余为共享/核算残差。日志停流后 60s GPU 中位 **257.6 MiB**（两轮 265.0/250.1，斜率≈0），属于稳定占用/缓存，不是 60s 内持续增长。
> 3. **A/B 早期 +88 MiB**：B 新增的设备状态卡在首屏被绘制，把该窗口的 GPU 光栅分配推过一个“大块分配”阈值；隐藏该卡后 B 回到 **107.7 MiB**，与 A 的 **107.3 MiB** 在 0.4 MiB 内一致。它是**每窗口一次性的稳定占用**，不是泄漏。
> 4. **突发后“反转”**：早期 +86 是阈值位置差异；一旦会话行/日志被绘制，A 也跨过同一阈值（A 107→202），早期差距消失。之后两版在 243–267 MiB，残余 −1 至 +27 MiB，**方向在两轮之间翻转**（日志 r1 B 高 23.7，r2 A 高 1.0；复测 A 高 2.6），不能判为稳定反转。复测后段 B 继续升高（agent-reconnect/flash）不在本轮 60s 停流实验范围内，未复现、未归因。

## 1　版本与固定条件

### 1.1 快照与归属

| 项目 | A | B |
|---|---|---|
| commit | `ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40` | `f1630e0252bc4f6054f33adf46f40b464a3259e3` |
| tree | `474a9f9288ea4fa826b38e65dd57a0b9bba0ce6f` | `2151c50daf5d81fc033fff279928c211297b62b5` |
| archive SHA256 | `fe6e65e1382385ed26bd896768c1e8b3e24f46ee4ed6d4bb0131d918f6dfe968` | `03997ef33d82db3cff7e98f3e225b4e5ac1f3de8926104758720f237787cec81` |
| package | `@local/skylight 0.4.0`（productName `Skylight`） | 同左 |
| 运行期归属 | Host/壳/前端实际加载文件哈希与快照标记逐项核对 | 同左 |

- A/B 各自独立只读快照（`scripts/runtime-perf/prepare.mjs` 导出，复用主仓只读 `node_modules`）；每轮运行前后快照哈希不变（`run.json.integrity`）。worker 分支只承载诊断脚本与证据，产品快照取自 main 提交。
- 每轮 `SKYLIGHT_HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP/TMP` 均为新建临时目录；不设 `DSH_*`；Host fixture 与壳都断言 home 前缀与空目录。
- 变体（hide-device / hide-body / 探索性 CSS）只改可写副本的 `shell/window.html`，产品 JS/数据与 attribution 哈希不变；`run.json.snapshot.variant` 记录 CSS 与改前/改后 SHA256。

### 1.2 固定条件（每轮实测）

| 条件 | 值 |
|---|---|
| Electron | `44.12.2`（`run.json.electron.packageElectron` 与 `facts.versions.electron`；`run.json.electron.version` 旧字段误写为 Skylight 包版本 0.4.0，不作为 Electron 版本） |
| 窗口内容像素 | `1280×820`（`BrowserWindow.getContentBounds()`；outer `1296×828`） |
| 窗口位置 | `x=320, y=110`（产品默认居中；各轮一致） |
| 显示器 | 主屏 `1920×1080`，workArea `1920×1040`，`scaleFactor=1`，单屏 |
| 页面 | `devicePixelRatio=1`，`innerWidth/Height=1280/820`，`visibilityState=visible`，`hasFocus=true` |
| 图形后端 | ANGLE D3D11（`gl=egl-angle, angle=d3d11`），`skiaBackendType=GaneshGL`，`inProcessGpu=false`，GPU 进程 sandboxed |
| GPU feature status | `gpu_compositing=enabled`、`rasterization=enabled`、`webgl=enabled`、`direct_rendering_display_compositor=disabled_off_ok`、`skia_graphite=unavailable_off` |
| 前台 | 启动后 `Page.bringToFront` + `BrowserWindow.focus()`；每阶段记录 `hasFocus/visibilityState`；采样器逐 tick 记录 `foregroundPid/windowForeground` |
| 截图尺寸 | CDP 页面截图 `1280×820`；OS 窗口截图 `1296×828`（含原生边框） |

- 机器非独占：轮前/轮后整机 CPU 11–23%，Orca/其他代理进程仍在运行；逐轮噪声写 `run-order.json`。未固定 CPU 频率/亲和性。
- 同一窗口尺寸、DPI、图形后端、前台状态用于 A/B；A/B 交错顺序见 `run-order.json`（A→B→B→A 冷启动，日志 A→B→B→A）。

## 2　指标定义与可测性

| 指标 | 来源 | 含义 | 本报告用途 |
|---|---|---|---|
| `PrivateMemorySize64` | `Get-Process` / `Win32_Process.PrivatePageCount` | 进程私有提交（commit），不是 RSS/显存 | 主口径；GPU 进程“193/260 MiB”即此值 |
| `WorkingSet64` | 同上 | 进程工作集（resident） | 辅助，排除“只是被换出” |
| `DedicatedUsage` | `Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory` | 按 PID/LUID 的专用显存（VRAM） | 判断 GPU 进程私有的增量是否真是显存 |
| `SharedUsage` | 同上 | 系统内存中与 GPU 共享的部分 | 辅助 |
| `TotalCommitted` | 同上 | 专用+共享+驱动提交 | 辅助 |
| `GPUAdapterMemory` | 同上（适配器） | 适配器总量 | 环境/噪声 |
| `app.getAppMetrics()` | Electron 主进程 | Chromium 自己的逐进程内存（GPU 项含 `privateBytes/workingSetSize`） | 与 OS 采样交叉核对 |
| `app.getGPUInfo('complete')` | Electron 主进程 | GL/ANGLE/D3D11/设备/overlay 属性 | 固定图形后端 |
| `chrome://gpu` | 未测 | — | **未测** |
| Chromium memory-infra 分配器分解 | 未测 | — | **未测**（浏览器级 CDP 追踪在本机挂起，已放弃） |

- **两套账不能相加**：GPU 进程私有提交包含 ANGLE/D3D11 运行时、命令缓冲、驱动堆等；`DedicatedUsage` 是显存账。报告同时给出两者，并在“未解释量”中保留差值。
- GPU 计数器类没有可用的 `IDProcess` 字段（实测为空），PID 从 `Name=pid_<pid>_luid_...` 解析；每个 PID 取其 LUID 行（本机一个活跃 AMD LUID + 一个虚拟显示 LUID）。
- 采样器每 tick 先 `Get-Process -Name electron`，仅在新 PID 出现时用 WMI 刷新命令行/父 PID；500ms 请求下实测查询耗时约 60–100ms（`samples.ndjson.durationMs`），实际间隔约 500–650ms。采样器自身内存约 85–90 MiB，运行在测量进程树之外。
- 交叉核对：`app.getAppMetrics()` 的 GPU 项 `privateBytes` 与 OS 采样一致（例如 B 冷启动 198496 KB = 193.8 MiB）；GPU 进程 `WorkingSet64` 约 129–138 MiB，明显小于私有提交，说明大部分私有页未驻留，但增量方向与私有提交一致。

## 3　当前窗口 193 → 260 的逐 PID 时间序列与分解

### 3.1 B 冷启动到日志注入（最终矩阵 B-log-r1/r2）

| 阶段 | 相对时间 | GPU 进程私有 MiB | GPU 专用 MiB | GPU 共享 MiB | renderer 私有 MiB | 整树私有 MiB |
|---|---:|---:|---:|---:|---:|---:|
| Host ready（壳未起） | 0 | — | — | — | — | ~90 |
| 首屏绘制中 | +0.7–1.5s | 33–75 | 1–11 | 0–17 | 45–47 | ~300 |
| 首屏稳定（无会话，B 冷启动） | +3s | **193.4** [193.0–193.8] | **122.5** [121.9–123.1] | 18.3 | 49.7 | 433.8 |
| 打开会话行（未点开） | +10s | **203.5** [200.4–206.6] | **130.2** [127.4–132.9] | 18.3–18.4 | 50.4 | 446.5 |
| 持续注入 1000 行（结束） | +25s | **260.5** [254.5–266.6] | **185.1** [179.2–190.9] | 19.3–19.4 | **109.7** [105.9–113.5] | **565.0** [555.4–574.5] |
| 第二段突发 1000 行（+2s） | +27s | 260.5 | 185.1 | 19.3–19.4 | 109.7 | 559.8 |
| 停流后 60s | +89s | **257.6** [250.1–265.0] | **183.7** [176.4–190.9] | 19.3–19.4 | **54.8** [51.6–57.9] | **496.9** [490.6–503.1] |

- “打开会话行”指 Host `serial.open` 后侧栏出现一行模拟串口，尚未点击进入日志视图；该行本身已让 A 跳过阈值（见 §4.2）。
- 日志注入期间 renderer 两轮分别从 47.6/53.1 升到 105.9/113.5 MiB，停流后回落到 51.6/57.9 MiB；GPU 进程在约 3s 内到 254.5–266.6 后不再随剩余行数增长（第二段 1000 行突发没有增加 GPU）。
- **补充单次：100 行就饱和**。`exploratory/log-100-lines-single`（100 行）feed-end GPU **265.0 / 190.9 MiB**，与 1000 行 r1 的 266.6 / 190.9 相同；该轮 renderer 只有 **55.4 MiB**（1000 行为 105.9–113.5）。说明日志的 GPU 增量是**视口大小的光栅分配**，不是按行累计；100 行足以触发同一档。
- 逐 PID 原始序列：`runs/B-log-r1/samples.ndjson`、`series/B-log-r1.csv`；逐样本字段含 `type/pid/ppid/privateBytes/workingSetBytes/dedicatedUsage/sharedUsage/totalCommitted`。

### 3.2 可解释 MiB 分解（以 B 两轮实测为准）

| 组成 | 判定依据 | GPU 进程私有 MiB（r1 / r2） | GPU 专用 MiB（r1 / r2） | 说明 |
|---|---|---:|---:|---|
| 空白 Electron 窗口基线 | `blank-r1/r2`（同 1280×820、同 DPI/后端；实测 39.84 / 40.10） | **40.0 / 40.0** | **11.1 / 11.1** | 含 GPU 进程自身、ANGLE/D3D11、一个窗口合成面 |
| Skylight 基础 UI（A 水平） | A 冷启动 `107.3` − 空白 `40.0` | **67.3 / 67.3** | **25.7 / 25.7** | 无设备卡；A 的侧栏/顶栏/空内容区 |
| 新增设备状态摘要卡 | B 冷 `193.4` − A 冷 `107.3`；隐藏后回到 107.7 | **86.1 / 86.1** | **85.7 / 85.7** | B 新增 `client-src/ui/device-status.js`；首屏即绘制“设备状态/未发现设备/重试” |
| 会话行（打开会话、未点开） | B 日志轮 idle − B 冷 `193.4` | **7.0 / 13.2** | **4.9 / 10.4** | 侧栏多一行；A 同位置增量为 +95.1（日志轮中位；独立 session-empty +96.1，见 §4.2） |
| 日志视口（1000 行） | 日志轮 feed-end − 同行 idle | **66.2 / 47.9** | **63.5 / 46.3** | 约 29 个 DOM 行/virtual list；第二段 1000 行不再增加 |
| **合计（= feed-end）** | 40.0+67.3+86.1+会话行+日志视口 | **266.6 / 254.5** | **190.9 / 179.2** | 两轮同结构；中位 **260.5**，复测 260.2 落在两轮之间 |

- **剩余未解释量（核算差，已包含在对应私有口径内）**：GPU 私有提交与“专用+共享”显存是两套账。以 B 冷启动 193.4 MiB 为例，按 GPU 私有口径已由“空白 40.0 + 基础 Skylight UI 67.3 + 设备卡 86.1”加满；按显存账为专用 122.5 + 共享 18.3 = 140.8 MiB，余 **52.7 MiB**（精确中位 193.445 − 122.515 − 18.245 = 52.685）是这 193.4 内部“私有提交 vs 专用+共享显存”的核算差（GPU 进程自身私有堆/ANGLE/D3D11 运行时/命令缓冲等，计数器无法进一步拆分），**不是要在 193.4 之外再加的第六项**。同理，B 日志 feed-end 两轮 266.6/254.5 MiB 中，GPU 计数器给出 190.9/179.2 MiB 专用 + 19.4/19.3 MiB 共享，余 **56.3/56.0 MiB** 为口径差（空白窗口同法余约 28.1 MiB，A 冷约 52.3 MiB，B 冷约 52.7 MiB）。该残差在空闲与日志间基本稳定，不随日志行数增长。
- **可解释比例**：两轮 feed-end 都可按“空白基线/基础 UI/设备卡/会话行/日志视口”逐项构造到实测值（上表）；按显存账，190.9/179.2 MiB 专用也由同样五项构成。**未解释的是“私有堆 vs 显存账”的口径差，不是未归因的 UI 区域**。
- 与“约 260 MiB”的对齐：复测 B sustained-end **260.2 MiB**；本轮 B feed-end **266.6/254.5 MiB（中位 260.5）**，复测值正好落在两轮之间。两轮差异集中在日志视口的光栅分配档（47.9–66.2 MiB），属于同一量级的档位波动；复测的 8300 行六场景、MCP/观察 WS 与本轮 1000+1000 行、无 MCP 消费者不同，不改变分解结构。

### 3.3 整树与“内存转移”核对

- B 两轮日志注入（feed-end − 同行 idle）：GPU 进程 **+66.2 / +47.9 MiB**，renderer **+58.3 / +60.4 MiB**，Host +4 MiB 左右，壳 browser 约 −1 MiB；**整树上升约 132 / 105 MiB**。三个方向都上升，没有“renderer/browser 下降抵消 GPU 上升”的转移。
- 但 GPU 与 renderer 的**分配位置**有约 10 MiB 的轮间波动：两轮 `GPU+renderer` 之和为 **372.5 / 368.0 MiB**（差 4.5），而 GPU 单项差 12.1 MiB、renderer 单项差 7.5 MiB。说明日志阶段的日志/字形/瓦片资源可以在 GPU 进程与 renderer 之间以约 10 MiB 量级换位（例如待上传/光栅缓存），因此 **GPU 单项 260 的读数有 10–15 MiB 的档位不确定性**；整树峰值（555–575 MiB）更稳定。
- 停流 60s 后 GPU 只降 **1.6 / 4.4 MiB**，renderer 降 **54.3 / 55.6 MiB**；整树回落约 **71 / 65 MiB**。GPU 部分是稳定占用，renderer 部分是可由 GC 回收的瞬态。
- 因此 193→260 的 GPU 增量是**真实的 GPU 侧资源增加**，不是其他进程内存搬移；但“GPU 进程 vs renderer”的精确分界有约 10 MiB 的轮间波动，报告用两轮范围/中位而不是单轮值下结论。

## 4　A/B 早期 +88 MiB 与突发后差异

### 4.1 冷启动逐 PID（最终矩阵中位数）

| 进程 | A 私有 MiB | B 私有 MiB | Δ（B−A） | A 专用 MiB | B 专用 MiB | Δ专用 |
|---|---:|---:|---:|---:|---:|---:|
| GPU 进程 | **107.3** | **193.4** | **+86.1** | **36.8** | **122.5** | **+85.7** |
| renderer | 48.1 | 49.7 | +1.6 | — | — | — |
| Host（run-as-node） | 91.4 | 94.5 | +3.1 | — | — | — |
| 壳 browser | 83.9 | 84.2 | +0.3 | — | — | — |
| utility | 12.1 | 12.1 | 0.0 | — | — | — |
| 整树 | 342.8 | 433.8 | +91.0 | — | — | — |

- 逐 PID 结论：**+88 几乎全部在 GPU 进程**（+86.1 MiB 私有，+85.7 MiB 专用）；renderer/壳/Host 的变化不足以解释（Host +3.1、renderer +1.6、壳 browser +0.3）。不是“内存转移”。
- 两组各 2 次重复：A `107.74/106.91`、B `193.84/193.05`；GPU 专用 A `37.45/36.19`、B `123.14/121.89`；方向与量级一致。

### 4.2 触发条件：隐藏设备卡 → B 回到 A

| 条件（同一窗口/DPI/后端） | GPU 私有 MiB | GPU 专用 MiB | GPU 共享 MiB | 结论 |
|---|---:|---:|---:|---|
| B 原样（冷启动） | 193.4 | 122.5 | 18.3 | 有设备卡 |
| B + `hide-device`（首屏前 CSS 隐藏卡片） r1/r2 | **107.82 / 107.64** | **37.45 / 37.45** | 18.14 / 18.14 | **与 A 的 107.3/36.8 在 0.4 MiB 内一致** |
| B + `hide-body`（首屏前隐藏 `body > *`） | **39.75** | **11.13** | 0.76 | 与空白窗口基线一致 |
| 空白窗口 r1/r2 | 39.84 / 40.10 | 11.12 | 0.74 | 无 UI 基线 |
| A 原样（冷启动） | 107.3 | 36.8 | 18.25 | 无设备卡 |

- **测到**：设备卡是 B 早期 +86 MiB 的**唯一 UI 来源**；隐藏它后 B 的 GPU 私有/专用与 A 无法区分；隐藏全部 body 后回到空白基线。设备卡的 JS/模型/2s 轮询仍在运行（仅 CSS 不画），说明这 86 MiB 是**绘制**产生的，不是模型/JS 持有。
- **测到（阈值不是卡片专属）**：A 只多一行会话行、尚未点开日志时，GPU 进程从 107.3 升到 **203.4 MiB / 专用 130.3 MiB**（`A-session-empty-r1`；相对冷启动 +96.1/+93.5）。同一量级的大块分配也发生在 A 上；B 因为设备卡已经跨过阈值，会话行只再加约 7–13 MiB（B 日志轮 idle 200.4/206.6）。这证明 +86 是**阈值位置效应**，不是设备卡特有成本。
- **测到**：卡片子元素的“绘制”是必要条件。探索性单次对照（`exploratory/`）：
  - `visibility:hidden`（保留布局、不画）→ 106.4 MiB；`display:none`/height 0 → 107.0–107.8；`opacity:0` → 107.8；
  - 只隐藏背景/只把文字设为 0/只隐藏按钮 → 仍 192.3–193.9 MiB；
  - 隐藏全部子元素、或只画卡片背景 → 108–109 MiB。
  - 即：**卡片背景本身不触发；任意一个子元素被绘制就触发；把所有子元素都去掉才不触发**。这不是“某个具体控件”的成本，而是绘制复杂度跨过阈值。
- **测到**：不是合成层问题。`LayerTree` 单次抓取只有 4 个 1280×820 层（root scroller/viewport），没有卡片专属层；卡片子树计算样式为 `display:grid`、无 `transform/filter/backdrop-filter/will-change`，背景纯色、圆角 12px。
- **测到**：诊断开关的指向：
  - `--disable-gpu-rasterization`：GPU 进程 **66.8 MiB** / 专用 **23.3 MiB**；整树 301.3 MiB，比 B 原样（433.8）少约 132 MiB（renderer/browser 基本不变）→ 是 GPU 光栅资源，不是转移。
  - `--disable-gpu-compositing`：GPU 进程 **27.8 MiB** / 专用 **0.5 MiB**；整树 270.0 MiB。
  - `--disable-lcd-text`：GPU 进程 **165.9 MiB** / 专用 **119.1 MiB**（私有降约 27.6 MiB、专用降约 3.3 MiB，部分下降，不能解释全部）。
  - 日志轮 `--disable-gpu-rasterization`（`exploratory/log-raster-off-single`）：feed-end GPU **81.5 / 27.4 MiB**，比 B 原样 266.6/190.9 少约 185/163 MiB；renderer 仍升到 112.8 MiB。说明 GPU 进程的日志增量也是 GPU 光栅资源，不是日志 JS 缓冲。
- **推断（量级吻合，未测分配器）**：+85.7 MiB 专用显存约等于两个大 RGBA 纹理/图集的量级（4096×4096×4 = 64 MiB + 2048×2048×4 = 16 MiB ≈ 80 MiB，加少量开销）。这与“字形/光栅图集跨 size class”一致，但本轮没有 memory-infra/驱动级分配器数据，**不能确认**具体是字形图集、tile atlas 还是驱动堆；报告把“具体分配器”标为**未测**。
- **测到**：窗口尺寸/布局只影响“落点”，B−A 差仍在同一档位：1024×640 最终轮 Δ 私有 +87.5 / 专用 +86.0 MiB（同一尺寸的探索性轮为 +57.5 / +53.0，低一档）、1280×820 +86.1 / +85.7、1600×900 +90.1 / +88.7。**差值与窗口面积不成比例**；1024 的两次落点（53 与 86）说明这是离散的大块 GPU 光栅分配档，窗口/布局改变的是落点而不是线性面积成本。

### 4.3 突发后的“反转”到底是什么

| 阶段 | A r1 | B r1 | Δ r1（B−A） | A r2 | B r2 | Δ r2（B−A） |
|---|---:|---:|---:|---:|---:|---:|
| 冷启动闲置（无会话行） | 107.7 | 193.8 | **+86.1** | 106.9 | 193.1 | **+86.1** |
| 打开会话行、未点开（日志轮 idle） | 201.1 | 200.4 | −0.8 | 203.8 | 206.7 | +2.9 |
| 打开会话行、未点开（独立 session-empty 轮） | 203.4 | 199.3 | **−4.1** | — | — | — |
| 持续 1000 行结束 | 242.9 | 266.6 | **+23.7** | 255.5 | 254.5 | **−1.0** |
| 第二段突发 1000 行（+2s） | 242.9 | 266.6 | +23.7 | 255.5 | 254.5 | −1.0 |
| 停流 60s | 238.2 | 265.0 | **+26.7** | 251.8 | 250.2 | **−1.7** |

- **测到：早期 +86 两轮都是 +86.1，方向/量级稳定**（专用 +85.7）。这是唯一稳定的 A/B 大差异。
- **测到：会话行阶段方向已经不稳**：日志轮 r1 −0.8、r2 +2.9，独立 session-empty 轮 **A 高 4.1**；早期 +86 消失，残余 ≤4 MiB。
- **测到：日志阶段的符号在两轮之间翻转**：r1 B 高 **23.7**，r2 A 高 **1.0**；停流 r1 B 高 26.7、r2 A 高 1.7。复测的 A 262.8/B 260.2（A 高 2.6）落在 r2/独立轮的方向，但 r1 是 B 高 24；**不能判为稳定反转**。
- **测到：12 MiB 档位波动同时出现在两版**。A 两轮 feed-end 242.9/255.5（+12.6），B 两轮 266.6/254.5（−12.1）；`GPU+renderer` 之和两轮接近（见 §3.3）。复测的 262.8/260.2 也在该范围内。因此 2.5–3.4 MiB 的“A 反而更高”落在档位波动内；复测 §5.3 的 DOM 行数差异（A 32/64、B 29/58）可以影响落点，但本轮无法逐行对齐（未挂 MutationObserver）。
- **逐阶段**：复测 A 从 idle 105–106 → sustained-start 213 → sustained-end 250 → burst-end 262.8；B 从 191–193 → 229 → 260 → 260.2。A 的跨步发生在会话/日志绘制时；B 的跨步发生在设备卡首屏。两者的**最终量级由同一类 GPU 光栅资源决定**，所以突发后接近。
- **测到（补充单次）：日志阶段的 B 残余也来自设备卡**。在 B 日志轮首屏前隐藏设备卡（`exploratory/log-hide-card-single`），feed-end GPU **242.5 MiB / 专用 169.1 MiB**，与 A r1 的 **242.9 / 170.1** 几乎相同；停流 60s 为 239.3/166.0，也与 A r1 的 238.2/167.0 相同。说明 B 日志轮的 +23.7（r1）不是日志视口代码更贵，而是设备卡在日志池中的边际占用；卡片冷启动 86 MiB，在日志阶段因共享光栅池/档位而缩到约 0–24 MiB。隐藏卡片可同时消除冷启动 +86 与日志高侧残余。
- **复测后段 B 继续升高**（agent-reconnect 346 vs A 298、flash 353 vs A 318）不在本轮实验内：本轮停流 60s 只看到 B 两轮 265.0/250.2、斜率≈0，没有持续增长；该后段差异**未复现、未归因**，需要单独场景实验。

## 5　对照实验

### 5.1 空白窗口

| 轮 | GPU 私有 MiB | GPU 专用 MiB | GPU 共享 MiB | 整树私有 MiB | 说明 |
|---|---:|---:|---:|---:|---|
| blank-r1 | 39.84 | 11.12 | 0.74 | 134.4 | 1280×820 空白页，无 Host |
| blank-r2 | 40.10 | 11.12 | 0.74 | 130.2 | 同上 |
| B-hide-body-r1 | 39.75 | 11.13 | 0.76 | 269.0（含 Host） | 产品页存在但 `body > *` 全不画 |

空白窗口给出 GPU 进程的固定基线：40 MiB 私有 / 11.1 MiB 专用。产品 A 的 107.3、B 的 193.4 都以此为底。

blank-r1/r2 原落盘在 C: 满盘（ENOSPC）时被截断，已于 2026-12-18 UTC 03:16–03:17 用同一配置（snap-B、1280×820、DPR=1、ANGLE D3D11、无 Host、sampler、idle 15s）重跑；GPU 进程基线 39.84/40.10 MiB（≈40.0）、专用 11.12、共享 0.74 与重跑前报告值（39.91/40.10、11.12、0.74）在 0.1 MiB 内一致；整树私有随 browser/renderer 进程波动为 134.4/130.2（原 124.6/134.4），不影响 GPU 进程口径的分解。

### 5.2 组件/图层

- 设备卡：§4.2；冷启动隐藏后 B = A（107.7 vs 107.3）；日志轮隐藏后 B 的 feed-end 242.5/169.1，与 A r1 242.9/170.1 相同（`exploratory/log-hide-card-single`，单次）。
- 探索性单次（`exploratory/`）：
  - 隐藏侧栏：96.1 MiB；隐藏内容区：107.8 MiB；隐藏顶栏：192.9 MiB（仍高）。
  - 隐藏卡片任一子元素：仍高；隐藏全部子元素/背景-only：108–109 MiB。
  - LayerTree：共 4 个层（其中 3 个 1280×820：root scroller/viewport，另 1 个 0×0 根层），无卡片专属层；卡片子树无 transform/filter/backdrop-filter/will-change。
- 结论：这是**绘制复杂度阈值**，不是某个 CSS 特效或某个 composited layer；任何足以跨过阈值的小元素（B 的设备卡、A 的会话行）都会触发同一量级的大块 GPU 光栅分配。

### 5.3 观察器开销（最终矩阵，session-empty，GPU 稳态窗口）

| 轮 | 观察器 | 采样间隔 | GPU 私有 MiB | GPU 专用 MiB | 备注 |
|---|---|---:|---:|---:|---|
| B-observer-full | 1s facts + MutationObserver + 额外 WS + CDP 截图 | 500ms | **200.5** | **127.4** | 截图在稳态窗口之后 |
| B-observer-sampler | 仅 PowerShell 采样 | 500ms | **198.9** | **126.1** | 基线 |
| B-observer-off | 无额外观察器 | 2000ms | **198.9** | **126.1** | 采样更稀；与 sampler 相同 |
| B-observer-shot | 仅 idle-end 一次 CDP 截图 | 500ms | 211.2 | 137.8 | 稳态窗口高于 sampler 12.3 MiB，但截图在窗口**之后**；属于 12 MiB 档位波动（见下） |
| B-observer-midshot | 静置 3s 时一次 CDP 截图 | 500ms | **208.2** | **130.2** | 截图前 199.6；截图后 4–15s 稳定在 208.2（+8.6/+4.1） |

- **测到**：full（1s facts + MutationObserver + 额外 WS + 截图）比 sampler 稳态高 **1.6 MiB 私有 / 1.3 MiB 专用**；off（2s 采样）与 sampler 完全相同。观察器对 193/260 的稳态读数影响 ≤2 MiB，**193/260 的主体不是测试装置**。
- **测到：CDP 截图若发生在测量窗内，会留下约 9 MiB 的稳定增量**。midshot 在 3s 截图前为 199.6 MiB；截图瞬间到 212.2，随后 4–15s 稳定在 **208.2 MiB（+8.6 私有 / +4.1 专用）**，到 15s 仍未回落。shot 轮在 idle-end 截图后的下一批样本从 211.2 跳到 243.8（+32.6 瞬态），随后点击会话行到 247.9。**本轮 A/B 冷启动与日志轮的截图都在停流/计时结束之后采集，因此 193/260 不含截图增量；复测同样在全部计时结束后截图。**
- shot 轮稳态 211.2 比 sampler 高 12.3 MiB，但截图发生在 idle-end 之后；同一 B 会话行状态在 4 个观察器轮出现 198.9–211.2 的两档，和日志阶段的 12 MiB 档位波动一致，不能归给截图。
- 额外 WS 空闲连接和 MutationObserver 在无日志注入时流量极小；有日志流量时的单独成本本轮**未单测**。

### 5.4 窗口重开（同一 Host、同一 userData、每窗新 GPU 进程）

| 轮 | 首窗 GPU 私有/专用 MiB | 第 2 窗 | 第 3 窗 | 结论 |
|---|---:|---:|---:|---|
| A-reopen | 108.0 / 37.5 | 124.7 / 36.2 | 122.9 / 37.5 | 暖窗私有堆 +15–17 MiB；专用显存不变 |
| B-reopen | 194.0 / 123.1 | 214.0 / 121.9 | 225.0 / 136.0 | 暖窗私有堆 +20–31 MiB；第 3 窗专用 +12.9 MiB（未定位） |

- 首窗/重开差异：**两版都有暖重开私有堆增加**（A +14.9–16.7、B +20.0–31.1 MiB），不是 B 特有；专用显存在 A 保持 36.2–37.5，在 B 前两窗 121.9–123.1、第三窗 136.0（+12.9，未定位，可能是保留的 UI/设备状态）。
- **+86 MiB 的设备卡分配在每个新窗口重复**：B 三窗专用 123.1/121.9/136.0，A 三窗 37.5/36.2/37.5；首窗与第二窗的专用差仍约 86 MiB。它是每窗口首绘的一次性占用，不是进程级泄漏。暖重开的 +15–31 MiB 私有堆与第三窗 +12.9 MiB 专用是**次级效应**，未定位到具体分配器（未测），不影响 +86 结论。

### 5.5 窗口尺寸（A/B 同尺寸对照）

| 内容尺寸 | A GPU 私有/专用 MiB | B GPU 私有/专用 MiB | Δ私有 / Δ专用 |
|---|---:|---:|---:|
| 1024×640（产品最小值，最终轮） | 98.2 / 39.3 | 185.7 / 125.3 | **+87.5 / +86.0** |
| 1024×640（探索性第二次，低一档） | 106.7 / 38.7 | 164.2 / 91.7 | +57.5 / +53.0 |
| 1280×820（固定条件） | 107.3 / 36.8 | 193.4 / 122.5 | **+86.1 / +85.7** |
| 1600×900 | 106.4 / 62.0 | 196.5 / 150.7 | **+90.1 / +88.7** |

- **B−A 差在 86–90 MiB 量级，不随窗口面积成比例**：1024 最终轮 +86.0、1280 +85.7、1600 +88.7（专用）；1024 的探索性轮落在低一档 +53.0。窗口/布局改变的是离散分配档的落点，不是线性面积成本。
- 该量级与两个大 RGBA 图集/纹理（4096²×4 = 64 MiB + 2048²×4 = 16 MiB ≈ 80 MiB，加少量开销）吻合；具体分配器（图集/tile/驱动堆）**未测**。

## 6　证据强度

| 结论 | 证据 | 强度 |
|---|---|---|
| B 冷启动 GPU 进程比 A 多约 86 MiB，全部在 GPU 进程，非转移 | 2 对冷启动 + 逐 PID + 专用显存 | **强（重复确认）** |
| 设备卡是唯一 UI 来源；隐藏后 B=A（107.7 vs 107.3） | hide-device 2 次 + hide-body + 空白 + A | **强（重复确认）** |
| 卡片“被绘制”才触发；背景/文字/按钮单独隐藏不移除 | 探索性单次 10 组 | **中（单次，方向一致）** |
| 触发的是 GPU 光栅/合成资源，不是 JS/层 | disable-gpu-rasterization/compositing 整树核对 | **强（方向大，单次开关）** |
| 193→260 的 +67（中位）主要是日志视口光栅 + 会话行；专用显存同步 +62.5 | B 日志 2 轮，逐阶段 | **强（重复确认）** |
| 停流 60s 不增长；100/1000/2000 行不按行线性增长 | 100 行 + 1000 行两轮 + 1000 行突发 + 60s 采样 | **强（方向一致，60s 边界）** |
| A 会话行也触发同一阈值（+95） | A 日志轮 idle（未点击）+ 独立 session-empty 轮 | **强（两套数据一致）** |
| 日志阶段两版都有约 12 MiB 档位波动，残余符号翻转 | 2×2 日志轮 + 独立 session-empty | **强（重复确认）** |
| 突发后残余 −1 至 +27 MiB 的方向 | 复测 3 对 A 高 2.5–3.4；本轮 r1 B 高 23.7、r2 A 高 1.0 | **弱/未复现（方向不稳）** |
| 观察器稳态影响 ≤2 MiB；窗内截图 +9 MiB | full/sampler/off/midshot 各 1 轮 | **中（单次，量级明确）** |
| 暖重开私有堆 +15–31 MiB、B 第三窗专用 +12.9 | A/B 各 1 轮 3 窗 | **中（单次，未定位分配器）** |
| 日志轮隐藏设备卡后 B = A（242.5 vs 242.9） | 1 次 B 补充轮 + A r1 | **中（单次，量级明确）** |
| 日志轮关闭 GPU 光栅后 GPU 81.5/27.4（renderer 仍 112.8） | 1 次 B 补充轮 | **中（单次，方向大）** |
| 100 行即饱和（265.0/190.9，与 1000 行相同） | 1 次 B 补充轮 + 1000 行两轮 | **中（单次 + 两轮方向一致）** |
| 具体分配器（tile/atlas/驱动） | memory-infra 追踪不可用 | **未测** |
| 复测后段 B 继续升高 | 本轮无 agent-reconnect/flash 场景 | **未测/未复现** |
| >60s soak、其他 GPU/DPI、chrome://gpu | 未做 | **未测** |

## 7　一次性分配 / 稳定占用 / 持续增长

| 类别 | 观察 | 证据 |
|---|---|---|
| **一次性分配** | B 设备卡的 +86 MiB 在首屏约 1s 内出现，之后 30s 平坦（斜率 ≈0.005 MiB/s）；每个新窗口重复；隐藏卡片则不发生 | §3.1、§4.2、§5.4 |
| **稳定占用** | 空闲 GPU 光栅资源（A 107/B 193）；日志视口 +47.9–66.2 MiB 在停流后 60s 仍为中位 257.6（斜率≈0）；专用显存中位 183.7 保持不变；100 行即饱和（265.0/190.9，与 1000 行相同） | §3.1、§3.3、§7 |
| **持续增长** | 30s 空闲与 60s 停流窗口内**未观察到**持续增长；不能外推到 >60s soak | §3.1、§6 |
| **瞬态（非 GPU 进程）** | renderer 日志期 +58.3 / +60.4 MiB，停流 60s 后回落 54.3 / 55.6 MiB；属于 DOM/JS 可回收内存 | §3.3 |

结论：本轮没有“泄漏”证据；看到的是**每窗口一次的 GPU 光栅分配 + 日志视口的光栅缓存占用**。长期（>60s）是否缓慢增长未测。

## 8　最小优化建议（只建议，不实施；需 owner 决定）

按“预期收益 / 风险”排序：

1. **冷启动不挂载设备状态摘要卡，或延迟到用户首次打开设备/会话后再挂载。**
   - 预期收益：冷启动 GPU 进程 **−86 MiB 私有 / −86 MiB 专用**（B 回到 A 的约 107 MiB 水平）；日志轮高侧还可再降约 **24 MiB**（B 隐藏卡片后 242.5 vs B 原样 266.6，单次；低档轮次约 12 MiB）。这是本轮重复确认的最大单项。
   - 风险：改变产品首屏信息可见性/需求；需要产品 owner 决定。改动后必须用本套件重跑冷启动 A/B 与日志轮，确认没有把 +86 移到日志阶段。
2. **若卡片必须首屏可见，降低首次绘制的复杂度**（例如先只画纯文本占位，用户交互后再画完整卡片/按钮）。
   - 预期收益：可能避免跨阈值，但不能保证；本轮只证明“隐藏全部子元素/不绘制”能移除，单独隐藏背景/文字/按钮都不行。必须先做小范围 A/B 测量。
   - 风险：UI 需求与可访问性；可能只是把分配推迟到交互时。
3. **不要用 `--disable-gpu-rasterization` / `--disable-gpu-compositing` 作为产品修复**：它们能降内存，但改变渲染路径与性能，只用于本轮归因。
4. **日志视口的 47.9–66.2 MiB GPU 光栅占用**：100 行即饱和（265.0/190.9，与 1000 行相同），再加 1000 行也不增长，说明不是逐行泄漏；若要做产品优化，应针对视口/图集/瓦片策略，而不是减少保留行数。需要单独设计，不建议本轮直接改。
5. **长期 soak**（>60s、反复开关窗口、真实设备/多会话）在改动前后各跑一次；本轮 60s 只能排除短时持续增长。

## 9　复跑方法

```powershell
# 0) 需要 Windows Node、PowerShell 5.1、git/tar、现有 node_modules（不安装）
# 1) 准备 A/B 只读快照 + 诊断变体（复用主仓 runtime-perf/prepare.mjs）
node scripts/runtime-gpu-diagnose/prepare.mjs `
  --runtime-perf C:\path\to\repo\scripts\runtime-perf `
  --node-modules C:\path\to\repo\node_modules `
  --out C:\Temp\skylight-gpu-diag

# 2) 运行 29 轮矩阵（约 20 分钟；串行、交错 A/B）
node scripts/runtime-gpu-diagnose/suite.mjs `
  --evidence deliverables/evidence/runtime-gpu-diagnose `
  --snapshots C:\Temp\skylight-gpu-diag `
  --runtime-perf C:\path\to\repo\scripts\runtime-perf

# 3) 汇总 / 清单 / 当前版本核对
node scripts/runtime-gpu-diagnose/summarize.mjs --evidence deliverables/evidence/runtime-gpu-diagnose
node scripts/runtime-gpu-diagnose/manifest.mjs --dir deliverables/evidence/runtime-gpu-diagnose
node scripts/runtime-gpu-diagnose/version-check.mjs `
  --repo C:\path\to\repo --current HEAD `
  --out deliverables/evidence/runtime-gpu-diagnose/version-check.json
```

- 单轮示例（B 日志 + 突发 + 60s 停流）见 `scripts/runtime-gpu-diagnose/README.md`。
- 预期输出：`runs/<name>/run.json`、`samples.ndjson`、`facts/`、`screenshots/`；`summary.json/md`、`series/*.csv`、`sha256-manifest.json`。
- 关键口径：同一 1280×820 内容尺寸、DPR=1、同一图形后端、同一前台状态；A/B 独立只读快照；不改 `scripts/runtime-perf/`。
- 若只需要复核本报告的两个问题：优先跑 `A-cold-r1/r2`、`B-cold-r1/r2`、`A-log-r1/r2`、`B-log-r1/r2`、`B-hide-device-r1/r2`、`blank-r1/r2`。

## 10　原始数据清单与 SHA256

- 证据根：`deliverables/evidence/runtime-gpu-diagnose/`
- `run-order.json`：29 轮计划/实际顺序、退出码、日志、轮前后噪声；A/B 交错 A→B→B→A（冷启动）与 A→B→B→A（日志）；blank-r1/r2 为重跑，条目保留原运行元数据于 `rerun.original`，重跑时未采集轮前后噪声（`noiseBefore/noiseAfter=null`）。
- `version-check.json`：main `e661d99` 与 B 的产品代码一致性（`productTreeEqual=true`，差异文件 0）。
- `snapshots/A|B/`：`.baseline-source.json`、`version-marker.json`；变体另含 `variant.json`（CSS、改前/改后 `window.html` SHA256）。
- `runs/<29 个轮次>/`：`run.json`、`samples.ndjson`（逐 tick 逐 PID）、`facts/*.json`、`screenshots/*`、`shell-stderr-*.log`。
- `exploratory/`：18 组单次补充（15 个组件/图层/样式/LayerTree 对照 + 3 个日志补充：隐藏设备卡、关闭 GPU 光栅、100 行），仅机制解释，非最终矩阵。
- `series/*.csv`：逐样本逐进程展开。
- `summary.json` / `summary.md`：逐轮稳定窗口与 A/B 配对差。
- `sha256-manifest.json`：证据包逐文件 SHA256（清单自身不列入）；报告文件的 SHA256 记录在 `report.sha256.txt`。

最终数字以 `summary.json` 与 `runs/*/run.json` 为准；本报告正文引用的是这些文件的中位数/范围。所有“未测/未复现/推断”均已在正文标注，不把推断写成结论。
