# 明窗 GPU 进程内存专项诊断（runtime-gpu-diagnose）

> **证据归档**　正式样本（1S）、探索样本（1E）、序列 CSV（1C）和部分截图（2G）已按方案 B 归档。快照根为 `D:\skylight-archive\20261219\c59d0b5276bff7a2d0f8248b46ee02346603d0ae`。
> [恢复清单](../../deliverables/SL-20261219-c59d0b5.tsv.txt) 的 SHA256 为 `fce0308eb4aa0d30913727a278da6aad97e4ae12c2d15c86c549eafdcdba0f87`。请先按[归档清理清单](../../deliverables/U-仓库瘦身-证据归档清理清单.md)「执行结果」中的示例选择对应组，恢复到独立限权副本，再查看示例路径中的归档文件。

只做隔离夹具里的诊断：复用 `scripts/runtime-perf/` 的 Host/壳/模拟串口，固定窗口与图形后端，逐 PID 采样
`PrivateMemorySize64` / `WorkingSet64` 与 Windows GPU 性能计数器；不改产品代码、不安装/替换、不碰真实设备与用户配置。

## 诊断对象

- A = `ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40`（整改前）。
- B = `f1630e0252bc4f6054f33adf46f40b464a3259e3`（当前产品代码；交付时 main `e661d99` 的 `app/host/mcp/shell/client-src/package*.json` 与之相同，见 `deliverables/evidence/runtime-gpu-diagnose/version-check.json`）。
- 固定条件：Electron `44.12.2`、窗口内容 `1280×820`、DPR=1、屏幕 1920×1080/缩放 100%、位置由产品默认（实测 contentBounds 320,110）、前台可见窗口、ANGLE D3D11（AMD Radeon R5 430）。
- 每次运行记录：`BrowserWindow.getContentBounds()`、`screen.getPrimaryDisplay()`、页面 `innerWidth/Height`、`devicePixelRatio`、`visibilityState/hasFocus`、Electron/Chromium 版本、`app.getGPUFeatureStatus()`、可得的 `app.getGPUInfo('complete')`、GPU 适配器计数器。

## 依赖

- Windows 10/11、PowerShell 5.1、Node 24（Windows Node）、`git`、`tar.exe`、`taskkill.exe`。
- 现有 `node_modules`（含 Electron、`ws`）；**不运行 npm install / postinstall / 安装器**。
- `scripts/runtime-perf/`（主仓 main 自带）；本目录的 `run.mjs` 通过 `--runtime-perf` 指向它，复用 `fixture.mjs`。
- 快照由 `scripts/runtime-perf/prepare.mjs` 导出；diagnose 目录只额外提供 `prepare.mjs` 包装与 `variant.mjs`。

## 快速开始（Windows Node）

```powershell
# 1. 导出 A/B 只读快照 + 两个可写 CSS 变体（hide-device / hide-body / control）
node scripts/runtime-gpu-diagnose/prepare.mjs `
  --runtime-perf C:\path\to\repo\scripts\runtime-perf `
  --node-modules C:\path\to\repo\node_modules `
  --out C:\Temp\skylight-gpu-diag

# 2. 串行跑诊断矩阵（约 20 分钟，含 4 个 60s 停流窗口）
node scripts/runtime-gpu-diagnose/suite.mjs `
  --evidence deliverables/evidence/runtime-gpu-diagnose `
  --snapshots C:\Temp\skylight-gpu-diag `
  --runtime-perf C:\path\to\repo\scripts\runtime-perf

# 3. 汇总 / 清单 / 版本核对
node scripts/runtime-gpu-diagnose/summarize.mjs --evidence deliverables/evidence/runtime-gpu-diagnose
node scripts/runtime-gpu-diagnose/manifest.mjs --dir deliverables/evidence/runtime-gpu-diagnose
node scripts/runtime-gpu-diagnose/version-check.mjs `
  --repo C:\path\to\repo --current HEAD `
  --out deliverables/evidence/runtime-gpu-diagnose/version-check.json
```

单次运行（调试/补充实验）：

```powershell
node scripts/runtime-gpu-diagnose/run.mjs `
  --config scripts/runtime-gpu-diagnose/config.json `
  --snapshot C:\Temp\skylight-gpu-diag\snap-B --label B `
  --mode log --feed-count 1000 --feed-delay 2 --feed2-count 1000 --feed2-delay 0 `
  --post-ms 60000 --idle-ms 10000 --observer sampler --interval 500 `
  --run-name B-log-manual `
  --out C:\Temp\gpu-diag-runs `
  --runtime-perf C:\path\to\repo\scripts\runtime-perf
```

## 模式与开关

| 参数 | 含义 |
|---|---|
| `--mode cold` | 只启动 Host+壳，首屏后静置；不打开会话（对应复测的 idle 采样点）。 |
| `--mode session-empty` | 创建会话、首屏静置后再点击会话行；用于“只有会话行/无日志”的阈值对照。 |
| `--mode log` | 打开会话 → 持续注入 → 可选第二段突发 → 停流后继续采样。 |
| `--mode blank` | 空白 Electron 窗口（同尺寸/DPI/图形后端），不启动 Host。 |
| `--mode reopen` | 首窗口静置 → 杀壳 → 用同一 userData 重开 → 重复；Host 保持。 |
| `--mode hide` | 运行时或首屏前隐藏组件（用于补充对照；首屏前隐藏建议直接用 `variant.mjs`）。 |
| `--observer full\|sampler\|off` | full=每 1s facts+MutationObserver+额外 WS+截图；sampler=仅 500ms 进程采样；off=2000ms 采样、无额外观察器。 |
| `--interval 500` | PowerShell 采样请求间隔（实测 tick 约 60–100ms 查询开销；`samples.ndjson` 记录实际 `durationMs`/间隔）。 |
| `--switch <name>` | 诊断开关，例如 `disable-gpu-rasterization`、`disable-gpu-compositing`、`disable-gpu`、`disable-lcd-text`。仅解释来源，不是优化建议。 |
| `--set-content WxH` | 强制内容像素尺寸（产品最小 1024×640；更小会被窗口最小尺寸钳制）。 |
| `--screenshot-mid` | 静置 3s 时插一次 CDP 截图，用于观察截图对后续 GPU 内存的影响。 |
| `--hide-after <name>` | 日志注入后隐藏组件（`config.json` 的 `hideSelectors`）；仅用于观察是否释放。 |

## 采样口径

- `sampler.ps1` 常驻 PowerShell，每 tick：
  - `Get-Process -Name electron` 取 `PrivateMemorySize64/WorkingSet64/VirtualMemorySize64/PagedMemorySize64/CPU/Threads/HandleCount/MainWindowHandle`；
  - 仅出现新 PID 时用 WMI 刷新命令行/父 PID（避免每 tick 360ms 的 WMI 开销）；
  - `Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory` 按 PID 取 `DedicatedUsage/SharedUsage/TotalCommitted`；
  - `Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory` 取适配器总量；
  - 前台窗口/可见性、采样器自身内存。
- 进程归属：显式 Host PID + 命令行含本次临时 home 的 Electron 进程及其后代；控制器、PowerShell 采样器不计入被测进程树。
- 原始 `samples.ndjson` 每行一个 tick；`series/<run>.csv` 为逐样本逐进程展开。

## 隔离

- 每轮新建临时 home：`skylight-retest-round-gpu-diag-*`；`SKYLIGHT_HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`TEMP/TMP` 均指到该目录。
- 不设 `DSH_*`；不读写真实 `%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、`~/.dsh`；不启动/关闭 DSH/Orca/桌面端。
- 只读快照通过 `prepare.mjs` 建立；`variant.mjs` 只复制快照并改 `shell/window.html` 注入一段 `<style>`，产品 JS/数据不改；`run.json` 记录改前/改后哈希与 variant.json。
- 结束只 `taskkill /PID <本轮壳或 Host> /T /F`，不按进程名杀其他 Electron。

## 输出

`deliverables/evidence/runtime-gpu-diagnose/`：

```
run-order.json                 计划/实际顺序、退出码、日志、轮前后噪声
version-check.json             main 与 B 快照的产品代码一致性核对
snapshots/                     A/B 的 .baseline-source.json、version-marker.json、变体 variant.json
runs/<name>/run.json           阶段、facts、观察器状态、feed、错误/警告、完整性
runs/<name>/samples.ndjson     逐 tick 逐 PID 原始采样
runs/<name>/facts/*.json       主进程事实（display/window/GPU info/app metrics）
runs/<name>/screenshots/       CDP 页面截图与 OS 窗口截图（full/shot 轮）
runs/<name>/shell-stderr-*.log 壳侧 stderr
logs/<name>.log                控制器 stdout/stderr
series/<name>.csv              逐样本逐进程 CSV
summary.json / summary.md      汇总与 A/B 配对差
sha256-manifest.json           证据包逐文件 SHA256
```

## 已知边界

- GPU 进程 `PrivateMemorySize64` **不是显存**；Windows 计数器的 Dedicated/Shared 是另一套账，两者不能直接相加。
- `app.getGPUInfo('complete')` 与 `getGPUFeatureStatus()` 可用；`chrome://gpu` 与 Chromium memory-infra 追踪本轮**未测/不可用**（追踪会挂起浏览器级 CDP，已放弃）。
- 采样器本身有开销：请求 500ms 时实测 tick 约 60–100ms 查询时间；观察器对照见报告。
- 60s 停流窗口只能说明“1 分钟内不增长”，不是长时间 soak；>60s 的持续增长未测。
- 变体只用于解释，不是产品修改；`display:none` / CSS 注入会改变布局，结论以“首屏前隐藏”的变体为主。
