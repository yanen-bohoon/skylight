# GPU 设备状态摘要卡首绘验证报告（明窗 Skylight 0.4.0）

- 验证对象：item 111 第一步——设备状态摘要卡「保持原样」首绘验证。
- 产品：`@local/skylight 0.4.0`（productName `Skylight`）；当前产品代码 `f1630e0252bc4f6054f33adf46f40b464a3259e3`（B，阶段 0–4 收口）。
- 版本核对：交付时 main `18f5dd77021e79f77bbe76cadcabd79f5a0f0086`；`git diff f1630e0..HEAD -- app host mcp shell client-src package.json package-lock.json` 为空（`productTreeEqual=true`）。
- 隔离与边界：只改测试夹具/可写快照副本；未改产品代码/测试、未安装或替换 Skylight、未操作真实串口/SSH/凭据/设备；未读写真实 `%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、`~/.dsh`。
- 证据根：`deliverables/evidence/runtime-gpu-card-validate/`；脚本：`scripts/runtime-gpu-card-validate/`。

> **结论先行：没有可观察的首绘中间态。**
>
> 设备卡的 `loading`（“正在读取设备投影…”）只作为 DOM 状态存在约 52.7–73.7 ms（中位 54.0 ms）；它没有被绘制。
> 5 轮主观测中，`loading` 区间内 Paint=0、rAF loading 帧=0；窗口 `ready-to-show`/可见 `show` 都发生在
> `ready`（“未发现设备 + 重试”）之后；第一张带卡片的内容帧已经是稳定态；首张卡片绘制之后 Layout=0。
> 因此按 owner 的规则：**只有一次稳定绘制，不做任何候选改动，报告“无中间态可改”并停止**。
> 三对 B 原样 vs 候选矩阵、40 MiB 门槛、DPI 150%、10 分钟停流、暖重开、计量后交互回归**均未执行**；
> 报告不宣称任何内存/交互改善，也不把“未执行”写成“通过”。

## 1　版本与固定条件

### 1.1 版本与快照

| 项目 | 值 |
|---|---|
| main（交付时） | `18f5dd77021e79f77bbe76cadcabd79f5a0f0086`，subject `docs(gpu-diag): 按专家复核收紧归因并更新下一步验证范围` |
| 产品代码（B） | commit `f1630e0252bc4f6054f33adf46f40b464a3259e3`；tree `2151c50daf5d81fc033fff279928c211297b62b5` |
| 快照 archive SHA256 | `03997ef33d82db3cff7e98f3e225b4e5ac1f3de8926104758720f237787cec81` |
| 快照 package | `@local/skylight 0.4.0`（productName `Skylight`，main `shell/main.mjs`） |
| 快照文件数 | 163（只读快照，`prepare.mjs` 写 0444） |
| 版本归属 | `version-check.json`：`mainAsExpected=true`、`productTreeEqual=true`、`snapshotIsProductCommit=true` |
| 工作区分支 | `yanen-bohoon/gpu-card-validate`，HEAD `18f5dd7`（与 main 同一提交） |

- 快照由 `scripts/runtime-perf/prepare.mjs` 从 main 的 `f1630e0` 导出；每轮运行前，壳加载器
  （`scripts/runtime-gpu-card-validate/shell-probe.mjs`）逐字节核对壳入口、`client.js` 与 attribution 哈希；
  本轮没有候选，快照没有被修改（`snapshot.json` 与 `run.json.snapshot` 记录 `client.js` / `window.html` 哈希）。
- 前一份 GPU 专项报告（`deliverables/U-GPU内存专项定位-报告.md`）的 B 结论仍以该报告为准；本报告不重做
  193/260 MiB 的整套矩阵，只回答“首绘到稳定之间是否存在中间态”。

### 1.2 固定条件（逐轮实测）

| 条件 | 值 |
|---|---|
| OS / CPU / 内存 | Windows 10 企业版 LTSC 10.0.19044（build 19044）；AMD Ryzen Threadripper 1950X 16C/32T；31.88 GiB |
| GPU / 驱动 | AMD Radeon R5 430，驱动 `27.20.11044.3005`；另有 GameViewer Virtual Display Adapter |
| Electron / Chromium / Node | Electron `44.12.2`；Chromium `152.0.7977.169`；Electron 内 Node `24.23.0`；控制器 Node `24.15.0` |
| 图形后端 | ANGLE D3D11（`displayType=ANGLE_D3D11`，`glImplementationParts=(gl=egl-angle,angle=d3d11)`，`skiaBackendType=GaneshGL`，`inProcessGpu=false`） |
| GPU feature status | `gpu_compositing=enabled`、`rasterization=enabled`、`webgl=enabled`、`skia_graphite=unavailable_off`、`direct_rendering_display_compositor=disabled_off_ok` |
| 窗口内容像素 | `1280×820`，位置 `x=320,y=110`（`BrowserWindow.getContentBounds()`） |
| 页面 | `innerWidth/innerHeight=1280/820`、`devicePixelRatio=1`、`visibilityState=visible`、`hasFocus=true` |
| 显示器 | 主屏 1920×1080，workArea 1920×1040，`scaleFactor=1`，单屏 |
| 前台 | 启动后 `Page.bringToFront` + `BrowserWindow.focus()`；每轮记录前台/可见性 |
| 运行方式 | Windows Node 24 控制器 + 真实 Electron 壳（快照 `shell/main.mjs`）+ Electron `ELECTRON_RUN_AS_NODE=1` Host；串口传输用 `runtime-perf/fixture.mjs` 的模拟 Device（唯一模拟点） |

### 1.3 隔离

- 每轮新建 `skylight-retest-round-gpu-card-validate-*` 临时目录；`SKYLIGHT_HOME`、`USERPROFILE`、`APPDATA`、
  `LOCALAPPDATA`、`TEMP`、`TMP` 全部指向该目录；不设 `DSH_*`；不打开真实串口/SSH/凭据。
- 壳的 `appData`/`userData` 在导入产品入口前显式设置到临时 home；宿主对 home 前缀做断言。
- 观测 preload 只在观测进程内注册（`session.registerPreloadScript`），不写入快照；产品 preload/入口不变。
- 只按本轮 PID `taskkill /T /F` 收掉本轮的壳/Host/sampler；不杀 DSH/Orca/桌面端。

### 1.4 运行清单

| 运行 | 类型 | 说明 |
|---|---|---|
| `B-first-paint-r1` … `B-first-paint-r5` | 主观测 | B 原样；不启用 `capturePage`（避免观测促成额外绘制）；用于结论计数 |
| `B-first-paint-capture-r1` | 补充取证 | 在状态变化时调用 `capturePage` 抓窗口；会额外触发帧，不进入主结论计数 |

每轮独立临时 home、串行、前台；实际顺序与退出码见 `deliverables/evidence/runtime-gpu-card-validate/run-order.json`。

## 2　首绘/稳定之间的布局/重绘观测

### 2.1 观测方法

1. 在文档创建前，用 `session.registerPreloadScript({type:'frame'})` 追加只读 observation preload
   （`early-observe-preload.mjs`）；它在隔离世界记录：
   - 设备卡每个 DOM 状态变化：`data-sh-device-status`、`data-sh-device-empty`、文本、`getBoundingClientRect()`；
   - 每帧 rAF 的卡片签名；
   - `paint` / `layout-shift` / `longtask` PerformanceObserver 条目；
   - 通过 `contextBridge` 把结果交给主世界，不写产品 DOM、不伪造文本。
2. 控制器尽早连接浏览器 CDP，开启 `devtools.timeline` + `blink` + `cc` tracing，记录 `Layout` / `Paint` 等事件；
   结束后只保留相关事件到 `trace-filtered.ndjson`，汇总到 `trace-summary.json`。
3. 观测结束（3–6 s）后抓 `stable-cdp.png`；截图不参与首绘计数。
4. 时间对齐：trace 的 `ts`（微秒，系统单调时钟）用 `Performance.getMetrics().Timestamp` 与页面
   `performance.timeOrigin` 换算成页面相对毫秒；状态时间直接取 preload 的 `performance.now()`。
   两套时间在 `summary.json` 中并列，结论只依赖“事件先后顺序”，不依赖单条 FCP 时间。

### 2.2 观察到的状态序列

每轮都出现同样三个 DOM 状态：

| 状态 | 选择器/属性 | 文本 | 卡片外框（x,y,w,h） | offset | 按钮 |
|---|---|---|---|---|---|
| 卡片挂载前 | `[data-sh-device-summary]` 内无 `[data-sh-device-status]` | — | — | — | — |
| loading | `data-sh-device-status="idle"`、`data-sh-device-empty="loading"` | `设备状态 正在读取设备投影…` | `302,40,978,61` | `978×61` | 无 |
| ready/empty | `data-sh-device-status="ready"`、子节点 `data-sh-device-empty="true"` | `设备状态 未发现设备 重试` | `302,40,978,95` | `978×95` | `重试` |

- 外框位置和宽度在 loading/ready 之间不变（`x=302,y=40,w=978`）；只有高度从 61 变为 95（+34px）。
- 这说明**DOM 上确有 loading 中间态**；问题在于它是否被画出来。

### 2.3 逐轮布局/绘制计数（主观测 5 轮）

| 运行 | loading DOM (ms) | ready DOM (ms) | loading 持续 (ms) | 首张卡片绘制 (trace) | FCP 条目 (ms) | ready-to-show (ms) | 可见 show (ms) | Layout 总数 | Paint 总数 | loading 区间 Paint | loading rAF 帧 | 首绘后 Layout |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| r1 | 714.1 | 767.4 | 53.3 | 930.8 | 908 | 906.2 | 921.2 | 6 | 9 | 0 | 0 | 0 |
| r2 | 559.8 | 613.8 | 54.0 | 826.1 | 796 | 795.8 | 811.8 | 6 | 9 | 0 | 0 | 0 |
| r3 | 570.4 | 623.1 | 52.7 | 836.9 | 828 | 811.6 | 832.6 | 6 | 7 | 0 | 0 | 0 |
| r4 | 371.3 | 445.0 | 73.7 | 508.6 | 892 | 484.3 | 500.3 | 6 | 7 | 0 | 0 | 0 |
| r5 | 412.0 | 475.9 | 63.9 | 542.2 | 920 | 516.9 | 537.9 | 6 | 7 | 0 | 0 | 0 |
| **中位** | **559.8** | **613.8** | **54.0** | **826.1** | **892** | **795.8** | **811.8** | **6** | **7** | **0** | **0** | **0** |

- `首张卡片绘制` 取 trace 中 `ready` 之后第一个 `Paint` 事件（`#document` 全文档绘制；卡片没有独立合成层，
  见既有专项报告 §4.2 的 LayerTree 结果）。`FCP 条目` 是 PerformanceObserver 的 `first-contentful-paint.startTime`；
  两者不完全一致（r4/r5 的 FCP 比 trace 首张卡片 Paint 晚约 380 ms，r1–r3 的 FCP 早约 9–30 ms），但都晚于
  `ready`；报告不把 FCP 条目当作精确首绘时刻，也不改变“loading 区间无 Paint”的判定。
- `loading 区间 Paint` 统计 `[loadingAt, readyAt)` 内的所有 trace `Paint`；5 轮都是 0。
- `loading rAF 帧` 统计 preload 中签名为 loading/idle 的动画帧；5 轮都是 0（第一帧卡片签名就是 ready）。
- `首绘后 Layout` 统计首张卡片 Paint 之后的 `Layout` 事件；5 轮都是 0。
- 换一个角度看“首绘到稳定”：从首次全文档 Paint（中位 468.8 ms）到首张卡片 Paint（中位 826.1 ms）之间，
  trace 记录到 **5 次 Layout**（r1–r5 都是 5 次；第 6 次在首次 Paint 之前），但**中间没有任何 Paint**；
  卡片的重绘次数为 **0**。这 5 次 Layout 里有 loading→ready 的布局，但 loading 从未被画出来；
  第一张卡片 Paint 已经是 stable 内容。首张卡片 Paint 之后 Layout=0。
- 仅观测口径的延迟（不是候选对照）：首个有效设备状态（`ready`）从导航起中位 **613.8 ms**；窗口可见 `show`
  中位 **811.8 ms**（比 ready 晚 153.8 ms）；首次全文档 Paint 中位 **468.8 ms**（此时卡片尚未出现），
  首张卡片 Paint 中位 **826.1 ms**。
  本轮没有打开会话/执行操作，所以“首次操作、各阶段末 10s、丢行、CPU、整树 Private Bytes”等矩阵指标没有数据（见 §4）。

### 2.4 代表性时间线（r2）

| 时间 (ms) | 事件 | 证据 |
|---:|---|---|
| 0 | 导航开始 | `performance.timeOrigin` |
| 438.5 / 584.7 / 612.1 | 3 次 Layout（页面骨架、loading 卡片的布局） | trace `Layout` |
| 470.0 | 首张全文档 Paint（此时卡片 DOM 尚未出现） | trace `Paint` `#document` |
| 559.8 | loading DOM 出现（61px 高） | preload MutationObserver |
| 613.8 | ready DOM 出现（95px 高，未发现设备 + 重试） | preload MutationObserver |
| 620.3 / 636.4 / 643.6 | ready 卡片与侧栏的布局；仍在首绘前 | trace `Layout` |
| 795.8 | 窗口 `ready-to-show` | Electron 主进程事件 |
| 811.8 | 窗口可见 `show`；此后才有可见帧 | Electron 主进程事件 |
| 826.1 | 首张卡片 Paint（`#document` + `HTML`） | trace `Paint` |
| 829.7 / 829.8 | 侧栏重绘（`#document` + `ASIDE`），无卡片 DOM 变化 | trace `Paint` |
| 845.4 / 845.5 | 后续侧栏重绘，无卡片 DOM 变化 | trace `Paint` |
| 1005.5 / 1005.6 | 后续侧栏重绘，无卡片 DOM 变化 | trace `Paint` |

- 5 轮都是同一结构：首张全文档 Paint 在 loading DOM 之前；loading 区间内没有任何 Paint；
  第一张带卡片的 Paint 已经在 ready 之后；可见 `show` 也在 ready 之后（中位 ready 613.8 ms，show 811.8 ms，
  show−ready 中位 +153.8 ms，范围 +55.3～+209.5 ms）。
- 因此窗口从隐藏变为可见时，卡片已经处于稳定态；用户看不到 loading 文案。

### 2.5 截图取证（补充，不作主判据）

- capture 轮在 `none` / `loading` / `ready` 三个状态各请求一次 `webContents.capturePage()`：
  - `none` 时刻图像 SHA256 `eeadf3d232613a00d00125f17c8871399a79cb312f3ae9d30e337230556572e5`（11343 字节，空白/骨架）；
  - `loading` 与 `ready` 时刻图像都返回 SHA256
    `ddc3539dca41ed8078116a58ec54eb8ea9357dc3bb0914b6ecd30721a424979e`（18416 字节，最终卡片），
    与 `ready-to-show` 截图相同。
  这说明 `capturePage` 是异步取“当前已呈现帧”，在 loading 请求完成时已经取到后面的最终卡片；**它既不能证明
  loading 被画过，也不能单独证明没画过**。因此本节只作视觉佐证，不参与 §2.3/§2.6 的判定。
- 主观测 6 轮的结束截图 `stable-cdp.png` 全部为同一字节
  （SHA256 `d73fb99b559fc9baf82163898aea0763d32bf205b5804c54f703977aa11bf225`，18468 字节，1280×820），
  且与既有 `runtime-gpu-diagnose/runs/B-cold-r1/screenshots/run-end-cdp.png` 的 SHA256 相同，
  说明稳定态视觉与此前基线一致。
- 主判据仍是 §2.3 的 trace `Paint` 与 preload rAF/DOM 时序：5/5 轮 loading 区间 Paint=0、loading rAF 帧=0。

### 2.6 小结

- **DOM 中间态存在**：loading 文案、61px 高卡片，约 52.7–73.7 ms。
- **可观察的绘制中间态不存在**：首次全文档 Paint 到首张卡片 Paint 之间有 5 次 Layout、但 0 次中间 Paint；
  loading 区间内没有 Paint、没有 rAF loading 帧；第一张带卡片的 Paint 已经是 ready/empty 稳定态；
  首张卡片绘制之后没有 Layout。
- 结论：当前产品在“首绘到稳定”之间**只有一次稳定卡片绘制**；按 owner 规则不做候选，停止。

## 3　候选说明

- **未生成候选**。原因见 §2：loading 中间态没有被绘制，首绘就是稳定态；候选（“首次提交一份完整可用快照、
  后续只更新变化字段”）不会改变第一张被光栅化的内容，按 owner 规则“若本来只有一次稳定绘制，则不做任何候选改动”。
- 因此没有候选 diff、没有候选快照、没有等视觉截图对照；仓库产品代码、测试、接口、数据模型均未修改。
- `config.json` 中的 `cardValidate.candidate` 与 `cardValidate.gate` 只是为“未来若出现可绘制中间态”保留的版本化配置；
  本轮没有执行，也没有把配置当作改动。

## 4　三对结果

| 计划项 | 状态 | 说明 |
|---|---|---|
| B 原样 vs 等视觉候选，交替三对 | **未执行** | 无候选；按停止规则不进入矩阵 |
| 60s 空闲 → 空会话 → 100 行 → 1000 行 → 停流 60s | **未执行** | 同上 |
| 整树 Private Bytes / GPU / renderer / 工作集 / 专用与共享 / CPU / 丢行 / 首个有效状态延迟 | **未执行** | 没有候选对照；不产生可比较数据 |
| 计量后截图/状态变化/断连/切换/滚动/复制 | **未执行** | 同上 |

- 本轮没有“配对差”或“阶段末 10s 中位/峰值”可报告；不能从本轮数据推断候选会省多少 MiB，也不能推断交互/日志阶段
  会改善或退化。若把既有专项报告的 A/B 或隐藏卡数值拿来当候选结果，是不成立的，本报告不这样做。

## 5　门槛计算与结论

owner 门槛（`config.json`）：

- 三对同向；
- 整树空闲配对中位至少省 **40 MiB**（约半数观察差，不是实测承诺）；
- 无等量转移（GPU 节省不能被其他进程等量抵消）；
- 无可重复的交互退化；
- 计量后功能检查通过。

本轮**没有进入门槛计算**：没有候选、没有三对数据，因此 `gate` 的分母/分子都不存在。结论是：

> **无中间态可改 → 不做候选 → 不跑矩阵 → 不计算门槛 → 停止。**

这不是“候选未达 40 MiB”，也不是“候选通过”；而是按 owner 的第一步规则在候选之前停止。报告不宣称
“仅空闲改善”，也不宣称任何交互/日志阶段改善。

## 6　计量后的截图/状态变化/断连/切换/滚动/复制验证

- **未执行**。这些检查属于“计量后另验”，前提是存在候选并完成三对矩阵；本轮没有候选。
- 本轮只做了首绘观测与稳定态截图（§2.5）；启动过程中的状态变化（loading→ready）由 preload 记录，
  不是计量后的交互回归验证。
- 未测项包括：设备状态后续变化（真实设备/断连）、会话切换、日志滚动、复制、主机断连重连、窗口重开。
  其中“设备状态变化/断连”需要真实或夹具设备事件；本轮没有把它们写成已验证。

## 7　通过后的 DPI 150% / 10 分钟停流恢复与暖重开

- **未执行**：门槛未进入（无候选），所以不满足“通过后再做”的前提。
- 未做 DPI 150%（实际像素/等视觉）、10 分钟停流增长趋势、同 Host 连续 5 次暖重开与旧 GPU PID 退出核对。
- 这些项目仍是后续候选入选后的检查项，本报告不外推单机结果。

## 8　证据强度、未测项与复跑方法

### 8.1 证据强度

| 结论 | 证据 | 强度 |
|---|---|---|
| loading 中间态在 DOM 上存在 | 5 轮 preload 状态序列；文本/几何一致；`summary.json.states` | **强（5/5 一致）** |
| loading 中间态没有被绘制 | loading 区间 Paint=0（5/5）；rAF loading 帧=0（5/5）；首张卡片 Paint 在 ready 后；capture 轮截图只作视觉补充（异步取帧，不作主判据） | **强（trace/rAF 两源一致）** |
| 第一张卡片就是稳定态 | 首张卡片 Paint 在 ready 之后；稳定结束截图 6/6 同 SHA，且与既有 B 冷启动基线截图同 SHA | **强（字节级一致）** |
| 首绘后没有卡片重排 | 首绘后 Layout=0（5/5）；ready 后无卡片 DOM mutation | **强（5/5 一致）** |
| 窗口可见时已稳定 | 可见 show 在 ready 之后（5/5，+55.3～+209.5 ms） | **强（5/5 一致）** |
| GPU 光栅分配机制/具体分配器 | 本轮未做分配器追踪，也未重测 Private Bytes | **未测（沿用既有专项报告）** |
| 交互/日志阶段改善或退化 | 未跑矩阵/功能检查 | **未测** |
| 其他 DPI/GPU/窗口尺寸 | 未做 | **未测/不可外推** |

### 8.2 未测项

- >6 s 的长期停留、10 分钟停流、反复开关窗口/暖重开。
- DPI 150%、其他窗口尺寸（1024×640、1600×900）、其他 GPU/驱动。
- 候选与 40 MiB 门槛、计量后交互回归（状态变化/断连/切换/滚动/复制）。
- Chromium memory-infra/驱动分配器级追踪；GPU Private Bytes 的重新测量（既有专项报告仍是该口径的依据）。
- Host 响应变慢、设备真实存在、较多设备/会话等场景；这些可能把 loading 中间态拖到可见区间，需重跑本观测。

### 8.3 复跑方法

```powershell
# 1) 导出只读 B 快照 + 复制 marker
node scripts/runtime-gpu-card-validate/prepare.mjs `
  --config scripts/runtime-gpu-card-validate/config.json `
  --out C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-card-validate `
  --evidence <repo>\deliverables\evidence\runtime-gpu-card-validate `
  --runtime-perf scripts/runtime-perf `
  --node-modules <repo>\node_modules

# 2) 5 轮主观测 + 1 轮截图取证
#    命令见 scripts/runtime-gpu-card-validate/README.md 的“复跑方法”

# 3) 汇总/版本核对/清单
node scripts/runtime-gpu-card-validate/summarize.mjs --evidence <repo>\deliverables\evidence\runtime-gpu-card-validate
node scripts/runtime-gpu-card-validate/version-check.mjs --config scripts/runtime-gpu-card-validate/config.json --repo <repo> --evidence <repo>\deliverables\evidence\runtime-gpu-card-validate
node scripts/runtime-gpu-card-validate/manifest.mjs --evidence <repo>\deliverables\evidence\runtime-gpu-card-validate

# 4) 编码守卫（提交后）
node --test test/encoding.test.mjs
```

预期结果：`summary.json.decision = stop-no-intermediate-state`；若出现 `loading 区间 Paint > 0` 或
`loading rAF 帧 > 0`，则 `decision` 变为 `candidate-required`，此时才需要按 owner 规则生成候选并跑最小矩阵。

## 附录 A　证据清单

证据根 `deliverables/evidence/runtime-gpu-card-validate/`：

```
run-order.json                 本轮计划/实际顺序、退出码、flags、矩阵未执行说明
snapshot.json                  快照 B 的 commit/tree/archive/package/attribution
snapshots/B/                   快照 marker 与 version-marker
runs/<6 轮>/run.json           单轮阶段、条件、状态摘要、trace 摘要、captures
runs/<6 轮>/first-paint-observation.json  完整状态序列、rAF、paint/source 条目
runs/<6 轮>/facts.json         主进程事实（display/window/GPU info/app metrics/events）
runs/<6 轮>/shell-observation.json        壳加载归属、preload/注入信息
runs/<6 轮>/trace-summary.json / trace-filtered.ndjson  布局/绘制事件
runs/<6 轮>/stable-cdp.png     稳定态 CDP 截图（6 轮同 SHA）
runs/B-first-paint-capture-r1/captures/   状态截图与 ready-to-show 截图
series/*.csv                   逐轮状态时间线与事件时间线
summary.json / summary.md      汇总与停止结论
version-check.json             main 18f5dd7 / 产品 f1630e0 / 快照 B 核对
scripts-manifest.json          本目录脚本/配置/报告哈希
sha256-manifest.json           证据包逐文件 SHA256（清单自身不列入）
manifest-verify.json           逐文件复算校验结果
report.sha256.txt              本报告 SHA256
encoding-guard.txt             编码守卫输出（提交后生成）
```

## 附录 B　清单与编码守卫

- `sha256-manifest.json` 覆盖证据包文件（不含清单自身与校验器自身的 `manifest-verify.json`）；
  `manifest-verify.json` 逐文件复算 `bytes/sha256`，结果为 `ok=true`、`problems=[]`。
- `report.sha256.txt` 记录本报告文件的 SHA256；以该文件为准（报告正文不自我引用哈希，避免改一行就失效）。
- 编码守卫：`node --test test/encoding.test.mjs` 在提交内容上 **6/6 通过**，输出在
  `deliverables/evidence/runtime-gpu-card-validate/encoding-guard.txt`。运行环境说明：该测试把全部被跟踪文件
  一次性传给 `git check-attr`；Windows `git.exe` 在 `spawnSync` 时报 `ENAMETOOLONG`（Windows 命令行长度限制），
  因此最终守卫在 WSL Node 下用显式 `GIT_DIR`/`GIT_WORK_TREE` 指向同一个 worktree 运行；检查的是同一份索引/文件，
  不是跳过检查。新文件遵循 `.gitattributes` 的 `text eol=lf`/`binary` 规则，无 BOM、无 NUL。
