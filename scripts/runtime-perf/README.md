# 明窗独立版性能复测套件（runtime-perf）

把 `scripts/runtime-main-baseline/`（tigerfish `dd57482`）的正式组夹具整理为可复跑、可离线重算的套件。
只测现有两个源码快照，不改产品代码、不安装/替换安装、不操作真实设备或凭据。

## 口径

- Host：Electron 44.12.2 的 `ELECTRON_RUN_AS_NODE=1`，真实 `createMainHost`/服务装配/HTTP/WS/管道/发现文件。
- MCP：Host 内置 HTTP `/mcp`，`tools/call`，项目 `baseline-main`。
- 前端：未改动的快照 `shell/main.mjs` + `shell/window.html` + 生成的 `client.js`；真实 Electron 窗口。
- 设备：仅串口传输用 `Device` 模拟；烧录只走真实 `withFlashSuspended` 的挂起、模拟输出、恢复。
- 输入：每轮 8300 行（正式口径），`B` + 8 位序号 + 空格 + 68 个 `x` + CRLF，80 字节；六段连续不重置。
- 场景：持续并读 1000（2ms）、突发 1000、Agent 停读 3000（约 1.2s）、观察 WS 停读 3000（约 1.2s）、Agent 重连 200、模拟烧录恢复 100。
- 每轮独立临时 `SKYLIGHT_HOME`、Electron appData/userData、SSH/日志/端口目录；运行前后核对快照哈希。

## 依赖

- Windows 10/11，PowerShell 5.1，`git`、`tar.exe`、`taskkill.exe`。
- Node 24.15.0（系统 Node，控制器）。
- 现有 `node_modules`（含 Electron 44.12.2、`ws`）；**不运行 npm install / postinstall / 安装器**。
- 干净检出没有 `node_modules` 时，用 `--node-modules <已有依赖目录>`；套件只建立只读 junction，不写依赖。

## 快速入口

冒烟（1 对 AB，每轮 330 行；**只验证链路/版本归属/校验器，不能当正式数据**）：

```powershell
node scripts/runtime-perf/run.mjs --profile smoke
```

正式复测（3 对 AB/BA/AB，每版 3 轮，每轮 8300 行；同机串行，约 6–9 分钟）：

```powershell
node scripts/runtime-perf/run.mjs --profile formal
```

默认版本来自 `runtime-perf.config.json`：A=`ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40`，B=`f1630e0252bc4f6054f33adf46f40b464a3259e3`。
可覆盖：

```powershell
node scripts/runtime-perf/run.mjs --profile formal `
  --version-a <commitA> --version-b <commitB> `
  --pairs 3 --out deliverables/evidence/runtime-perf/candidate-x
```

已有快照（不重新 `git archive`）：

```powershell
node scripts/runtime-perf/run.mjs --profile smoke `
  --snapshot-a C:\Temp\snapshot-A --snapshot-b C:\Temp\snapshot-B `
  --node-modules C:\path\to\node_modules --out deliverables/evidence/runtime-perf/smoke
```

退出码：0 = 全部计划轮次有效且套件步骤通过；1 = 存在无效轮或离线步骤失败；2 = 参数/依赖错误。
失败轮原样保留在 `attempts/`，不会静默剔除。

## 输出

默认 `deliverables/evidence/runtime-perf/`（冒烟在 `.../runtime-perf/smoke/`）：

```
manifest.json                 两版本 commit/tree/archive、逐文件哈希、脚本/配置指纹
environment.json              OS/CPU/内存/Node/Electron/噪声/快照路径
run-order.json                实际顺序、每次尝试、有效/无效轮、离线步骤退出码
snapshots/                    A/B 的 .baseline-source.json 与 version-marker.json
rounds/round-NN-X/round.json  逐轮原始数据（注入/WS/MCP/DOM/归档/内存/CPU/持久化/截图元数据）
rounds/round-NN-X/*.png       CDP 页面截图与 OS 窗口截图（运行号徽标）
rounds/round-NN-X/host-stderr.log
logs/                         每次尝试的 stdout/stderr
summary.json / compare.json   分组中位数/范围/配对差/变化率/判定
compare.md                    简明中文对照表
validation.json               逐轮与整组完整性、版本归属、工具指纹校验
negatives/results.json        空数据/删一行/重复一行/去 DOM/换来源的拒绝结果
recompute.json                从原始 JSON 独立复算 DOM P95、整树内存、序列
report.md                     自动生成的中文差异报告
sha256-manifest.json          证据包逐文件 SHA256
```

## 离线校验、重算与报告

不重新跑测量，只读原始目录：

```powershell
node scripts/runtime-perf/validate.mjs --evidence deliverables/evidence/runtime-perf --manifest deliverables/evidence/runtime-perf/manifest.json --profile formal
node scripts/runtime-perf/summarize.mjs --evidence deliverables/evidence/runtime-perf
node scripts/runtime-perf/negatives.mjs --evidence deliverables/evidence/runtime-perf --manifest deliverables/evidence/runtime-perf/manifest.json --profile formal
node scripts/runtime-perf/recompute.mjs --evidence deliverables/evidence/runtime-perf --pair 1 --profile formal
node scripts/runtime-perf/report.mjs --evidence deliverables/evidence/runtime-perf --manifest deliverables/evidence/runtime-perf/manifest.json
node scripts/runtime-perf/manifest.mjs --evidence deliverables/evidence/runtime-perf --include deliverables/evidence/runtime-perf/report.md
```

- `validate` 重新从原始 `receivedIds`/`mcpIds`/`domEvents`/`bLineIds` 重算，不信任预计算字段。
- 负例通过 `--expect-label/--expect-round` 强制外部身份；“把 B 的来源换成 A”会因 commit/哈希/manifest 不符被拒绝。
- `recompute` 对任意一对重新计算持续段 DOM P95、整树私有内存、8300 序列；不把 summary 当输入。
- 工具/配置指纹变化时，`validate` 报 `config-fingerprint`，结果只能参考，不能与历史数据直接比较。

## 配置

`runtime-perf.config.json` 版本化保存：版本 A/B、输入行格式、六场景与停读时长、采样点、统计口径、正式/冒烟 counts、噪声判定规则、证据路径、指纹包含文件。
修改 `input`、`scenarios`、`sampling`、`comparison` 或升级 Electron/Node 后，**不要**与旧数据直接比较；套件会在 manifest/round 中记录指纹并在校验时提示。

## 验收与限制

- 不证明：逐行前端接收时间、逐行 write/fsync 分位、raw fsync 完成计数、GPU 合成/屏幕像素、断电恢复、Host 崩溃重启、真实烧录、真实驱动溢出、超过 100000 行/32MiB 保留窗口的恢复。
- DOM 是 MutationObserver 检出非零布局高度的叶节点，可能含 overscan；虚拟列表不要求全部行同时可见。
- MCP 在突发/停读段每轮可能只有 1 个计时样本，P50=P95 是单值，不是尾延迟分布。
- 内存是 `PrivateMemorySize64` 阶段末值，不是 RSS/峰值；CPU 是累计 CPU 秒差/墙钟差，100% = 一个逻辑核。
- 3 轮/版的配对差在噪声内或方向不一致时，报告标“持平/证据不足”，不强行给胜负。

## 与 item 106 冻结夹具的关系

`scripts/runtime-main-retest/` 是 item 106 实际测量时使用的冻结夹具（其脚本 SHA256 记录在
`deliverables/evidence/runtime-main-retest/manifest.json`）。本目录是同一口径的可复用套件：
配置化、带冒烟模式、离线报告与干净检出入口。两套脚本行为一致；若需复现 item 106 的原始指纹，
请使用 `runtime-main-retest`，不要用本目录覆盖其证据。
