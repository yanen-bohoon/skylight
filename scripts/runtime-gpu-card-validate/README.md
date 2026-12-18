# 设备状态摘要卡首绘验证（runtime-gpu-card-validate）

对象：明窗 Skylight `@local/skylight 0.4.0` 的当前产品代码（`f1630e0`），验证 item 111 的第一步——
**设备状态摘要卡从首绘到稳定之间是否存在可观察的中间态**。本轮只做隔离观测，不改产品代码、不生成候选、
不跑内存矩阵；原因见下面的“停止规则”。

## 结论先行

- 5 轮 B 原样首绘观测（另 1 轮截图取证）都得到同一结构：
  `loading` DOM 存在约 52.7–73.7 ms（中位 54.0 ms），但**没有被绘制**；
  窗口 `ready-to-show` / 可见 `show` 都发生在 `ready` 态之后；
  第一帧带卡片的内容已经是稳定的“未发现设备 + 重试”态；首绘后 Layout=0。
- 因此按 owner 的规则：**只有一次稳定绘制，不做候选改动，停止**。
  三对 B 原样 vs 候选矩阵、40 MiB 门槛、DPI 150%、10 分钟停流、暖重开都**未执行**。
- 原始数据与结论在 `deliverables/evidence/runtime-gpu-card-validate/`；
  正式报告在 `deliverables/U-GPU设备卡首绘验证-报告.md`。

## 版本与固定条件

| 项目 | 值 |
|---|---|
| main（交付时） | `18f5dd77021e79f77bbe76cadcabd79f5a0f0086`（docs(gpu-diag): 按专家复核收紧归因并更新下一步验证范围） |
| 产品代码 | `f1630e0252bc4f6054f33adf46f40b464a3259e3`；`productTreeEqual=true` |
| 快照 B | commit `f1630e0`，tree `2151c50daf5d81fc033fff279928c211297b62b5`，archive SHA256 `03997ef33d82db3cff7e98f3e225b4e5ac1f3de8926104758720f237787cec81` |
| 窗口内容像素 | `1280×820`，位置 `x=320,y=110`，DPR=1 |
| 显示器 | 1920×1080，workArea 1920×1040，scaleFactor=1 |
| 图形后端 | Electron 44.12.2 / Chromium 152.0.7977.169，ANGLE D3D11（AMD Radeon R5 430，27.20.11044.3005），skiaBackendType=GaneshGL |
| 页面状态 | `visibilityState=visible`，`hasFocus=true`，每轮记录 contentBounds/innerWidth/devicePixelRatio |

## 目录与脚本

```
scripts/runtime-gpu-card-validate/
  config.json                版本化配置：窗口/DPI/阶段/候选开关/门槛/后置检查（本轮只用到观测参数）
  README.md                  本文件
  prepare.mjs                复用 runtime-perf/prepare.mjs 导出只读 B 快照，复制 marker 到证据
  shell-probe.mjs            壳加载器：归属校验、可选候选 variant 校验、observation preload、取证截图
  early-observe-preload.mjs  首绘观测 preload（隔离世界，只读 DOM/performance，contextBridge 暴露 dump）
  early-observe.js           debugger 注入版观测脚本（保留作对照；首载导航通常早于 addScript 注册）
  observe-first-paint.mjs    单轮首绘观测执行器（Windows Node）
  summarize.mjs              汇总状态/布局/绘制，输出 summary.json/md、run-order.json、series CSV
  version-check.mjs          复用 runtime-gpu-diagnose/version-check.mjs，补 expectedMain/快照信息
  manifest.mjs               复用 runtime-gpu-diagnose/manifest.mjs，复算校验并写 scripts-manifest.json
```

复用但不修改：

- `scripts/runtime-perf/prepare.mjs`、`fixture.mjs`、`common.mjs`：只读快照导出与 Host/模拟串口。
- `scripts/runtime-gpu-diagnose/probe-common.mjs`、`version-check.mjs`、`manifest.mjs`、`sampler.ps1`：观测与清单口径。
- 本目录不修改上述文件、不改产品代码/接口/数据模型，也不安装/替换 Skylight。

## 复跑方法（Windows Node / PowerShell 5.1）

以下命令在仓库根目录执行；`node` 指 Windows Node 24（不是 WSL 里的 Node）。

```powershell
# 1) 导出只读 B 快照（复用 runtime-perf prepare.mjs），并把 marker 复制进证据
node scripts/runtime-gpu-card-validate/prepare.mjs `
  --config scripts/runtime-gpu-card-validate/config.json `
  --out C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-card-validate `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\deliverables\evidence\runtime-gpu-card-validate `
  --runtime-perf scripts/runtime-perf `
  --node-modules C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\node_modules

# 2) 5 轮主观测 + 1 轮截图取证（每轮独立临时 home；窗口串行、前台）
1..5 | ForEach-Object {
  node scripts/runtime-gpu-card-validate/observe-first-paint.mjs `
    --config scripts/runtime-gpu-card-validate/config.json `
    --snapshot C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-card-validate\snap-B `
    --out C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\deliverables\evidence\runtime-gpu-card-validate\runs `
    --runtime-perf scripts/runtime-perf --idle-ms 6000 --no-captures --run-name "B-first-paint-r$_"
}
node scripts/runtime-gpu-card-validate/observe-first-paint.mjs `
  --config scripts/runtime-gpu-card-validate/config.json `
  --snapshot C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-card-validate\snap-B `
  --out C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\deliverables\evidence\runtime-gpu-card-validate\runs `
  --runtime-perf scripts/runtime-perf --idle-ms 3000 --capture-states --run-name B-first-paint-capture-r1

# 3) 汇总与决策
node scripts/runtime-gpu-card-validate/summarize.mjs `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\deliverables\evidence\runtime-gpu-card-validate

# 4) 版本核对
node scripts/runtime-gpu-card-validate/version-check.mjs `
  --config scripts/runtime-gpu-card-validate/config.json `
  --repo C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\deliverables\evidence\runtime-gpu-card-validate

# 5) 报告写完后生成清单（scripts-manifest + sha256-manifest + 复算校验）
node scripts/runtime-gpu-card-validate/manifest.mjs `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-card-validate\deliverables\evidence\runtime-gpu-card-validate

# 6) 编码守卫（新文件提交后运行；它读 git ls-files，未跟踪文件不会加入）
node --test test/encoding.test.mjs
```

## 判定规则（owner 已批准）

1. 先看首次绘制到稳定之间有几布局/重绘。
2. 若本来只有一次稳定绘制：不做候选、报告“无中间态可改”、停止并保留证据。
3. 若确有被绘制的中间态：才在隔离快照副本上做等视觉候选（保持卡片外框/栏宽/行高/位置，首次提交一份完整可用快照，
   后续只更新变化字段），再跑独立的交替三对、40 MiB 门槛与交互回归。本轮未进入这一分支，候选与矩阵均未执行。

`config.json` 仍保留 `cardValidate.candidate` 与 `cardValidate.gate` 两段版本化配置，供未来出现可绘制中间态时使用；
为避免误导，本轮没有生成候选补丁，也没有把“未执行”写成“通过”。

## 观测口径

每轮：

1. `spawn` 真实 Electron 壳（快照 `shell/main.mjs`）与 Electron `ELECTRON_RUN_AS_NODE=1` 的真实 Host fixture；
   串口传输用 `runtime-perf/fixture.mjs` 的模拟 Device（唯一模拟点）。
2. 通过 `session.registerPreloadScript({type:'frame'})` 追加一个只读 observation preload；它在产品 preload 之前运行，
   在隔离世界记录：
   - 设备卡每个 DOM 状态变化（`data-sh-device-status`、`data-sh-device-empty`、文本、`getBoundingClientRect`）；
   - 每帧 rAF 的卡片签名；
   - `paint` / `layout-shift` / `longtask` PerformanceObserver 条目。
3. 控制器尽早连接浏览器 CDP，开启 `devtools.timeline` + `blink` + `cc` tracing，记录 `Layout` / `Paint` 等事件；
   观测结束后停止 tracing，只把相关事件写入 `trace-filtered.ndjson`。
4. 观测结束（默认 3–6s）后抓 `stable-cdp.png`；截图不参与首绘计数。
5. 时间对齐：`Trace.ts`（微秒、系统单调时钟）用 `Performance.getMetrics().Timestamp` 与页面 `performance.timeOrigin`
   换算成页面相对毫秒；状态时间直接用 preload 的 `performance.now()`。两者在 `summary.json` 中并列给出。

判定“中间态是否被绘制”：

- 取 `loading` DOM 状态的区间 `[loadingAt, readyAt)`；
- 若区间内有任一 `Paint` 事件、或任一 rAF 帧记录到 loading 签名，则视为被绘制；
- 本轮 5 轮主观测的区间内 Paint 均为 0，rAF loading 帧均为 0；首绘后的 Layout 均为 0。
- 截图是补充证据，不是主判据：`capturePage` 异步取“当前已呈现帧”，在 capture 轮里 `none` 抓到空白/骨架，
  `loading`/`ready` 两次都抓到最终卡片（与 `ready-to-show` 相同）；它可能返回更晚的帧，不能单独证明 loading 画过或没画过。
  主观测 5 轮不启用 `capturePage`（`--no-captures`），避免观测促成额外绘制；稳定结束截图仍由 CDP 在观测结束后抓取。

## 隔离与红线

- 每轮新建 `skylight-retest-round-gpu-card-validate-*` 临时 home；`SKYLIGHT_HOME`、`USERPROFILE`、`APPDATA`、
  `LOCALAPPDATA`、`TEMP`、`TMP` 全部指向该目录；不设 `DSH_*`。
- 不读写真实 `%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、`~/.dsh`；不碰真实串口/SSH/凭据/设备。
- 不安装/替换 Skylight；不杀 DSH/Orca/桌面端；只按本轮 PID `taskkill /T /F` 收掉本轮的壳/Host/sampler。
- 快照只读（`prepare.mjs` 写 0444），观测 preload 只存在于本进程，不改快照文件。
- 不 push、不开 PR；本轮只在 worker 分支提交脚本、证据与报告。

## 已知边界

- 只测了 1 台机器、1 个 GPU、1 个 DPI、1280×820、冷启动；不把结果外推到其他 DPI/GPU/窗口尺寸。
- “loading 未被绘制”是当前 Electron 隐藏窗口 + `ready-to-show` 显示策略下的结果；若产品改变显示时机或 Host 响应变慢，
  中间态可能变成可见，需要重跑本观测。
- FCP/First Paint PerformanceObserver 的 `startTime` 与 CDP trace 的 Paint 时间不完全一致（r4/r5 的 FCP 晚约 380 ms，
  r1–r3 的 FCP 早约 9–30 ms）；报告只把“两者都发生在 ready 之后、loading 区间内没有 Paint”作为结论依据，
  不把单条时间当作精确首绘时刻。
- 截图 `capturePage` 在窗口隐藏/首帧未呈现时会返回骨架/空白或最终卡片；它不是首绘计时器，只作视觉佐证。
- 本轮没有分配器级追踪，也没有重新测量 GPU Private Bytes；设备卡的 GPU 光栅分配量仍以既有专项报告为准。
