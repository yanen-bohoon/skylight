# 日志视口 GPU 光栅成本验证（runtime-gpu-log-viewport）

对象：明窗 Skylight `@local/skylight 0.4.0` 的当前产品代码 `f1630e0`（B，阶段 0–4 收口）。
本轮只做隔离验证与候选对照：**固定可见内容、尺寸、字体和滚动轨迹，只改视口外预渲染行数
（`LOG_OVERSCAN_ROWS`）**；再用相同行列/字体的“重复字符 vs 不同字符”区分字形/图集相关性。
所有候选只存在于可写快照副本或运行时注入，仓库产品代码、测试、安装目录均不改。

## 结论先行（详见正式报告）

- 基线：B 原样（overscan 8），1000 行、1280×820、DPR=1、前台；记录空闲、进入日志视口、
  1000 行注入后、顶部停稳、固定步长滚到底停稳 2s 的整树/GPU/renderer/工作集/专用共享/CPU/
  帧间隔/空白帧。
- 变体：`LOG_OVERSCAN_ROWS` = 0 / 8（基线）/ 128；每档 3 次，循环间轮转顺序。
- 字形：同 1000 行、同行列/字体/80 字节，内容 A 为 78 个 `A`，内容 B 为
  `B` + 8 位序号 + 空格 + 68 个 `x`；各 3 次。
- 判定：三次配对方向一致、条件范围不重叠、幅度超过测量分辨率才算“可重复信号”；否则写
  “未检出可重复信号”。自动汇总只陈述数值与门槛，正式结论以
  `deliverables/U-GPU日志视口验证-报告.md` 为准。

## 版本与固定条件

| 项目 | 值 |
|---|---|
| 产品代码 | `f1630e0252bc4f6054f33adf46f40b464a3259e3`（tree `2151c50d…`） |
| 期望 main | `a9c398c51d1bc736a1f89589a476b79b4025f80b` |
| 窗口内容像素 | `1280×820`，位置由产品默认（实测约 `x=320,y=110`） |
| 页面 | `innerWidth/Height=1280/820`、`devicePixelRatio=1`、`visibilityState=visible`、`hasFocus=true` |
| 图形后端 | 同既有 GPU 专项：Electron 44.12.2、ANGLE D3D11、skiaBackendType=GaneshGL；每轮 `facts` 记录 |
| 日志 | 1000 行、每行 80 字节（含 CRLF）、`--dsl-log-row-h: 27px`、12px 等宽字体、列宽实测 158 字符 |
| 滚动 | `scrollTop=0` → 每 40ms 固定 +270px（10 行）→ 到底 → 停稳 2s → 采样 3s；逐 step/逐 rAF 记录 scrollTop |
| 隔离 | 每轮新建 `skylight-log-viewport-round-*`；`SKYLIGHT_HOME`/`HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`TEMP`/`TMP` 全指向它；不设 `DSH_*`；不碰真实 `%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、`~/.dsh` |

## 目录

```
scripts/runtime-gpu-log-viewport/
  config.json               版本化配置：窗口/输入/阶段/滚动轨迹/overscan 档位/字形内容/分析门槛
  font-profile.json         产品 CSS 字体/行高/列宽/日志矩形的版本化实测记录（不修改，只校验）
  README.md                 本文件
  prepare.mjs               复用 runtime-perf/prepare.mjs 导出 B 快照，并生成 0/128 变体
  fixture-log-viewport.mjs  从 runtime-perf/fixture.mjs 派生：Host 装配不变，增加变体归属与重复字符输入
  shell-probe.mjs           壳加载器：隔离 appData/userData、归属校验、主进程事实端点
  run.mjs                   单轮执行器：打开会话、注入 1000 行、固定轨迹滚动、采样/截图/落盘
  suite.mjs                 12 轮矩阵（3 循环 × 4 条件，拉丁方轮转），串行前台
  summarize.mjs             逐窗口统计、配对差、重复性、内容/轨迹一致性、信号判定
  version-check.mjs         产品树/快照/worker HEAD 核对
  manifest.mjs              scripts-manifest + sha256-manifest + 逐文件复算
```

复用但不修改：

- `scripts/runtime-perf/prepare.mjs`、`fixture.mjs`、`common.mjs`：只读快照导出与 Host/模拟串口口径。
- `scripts/runtime-gpu-diagnose/sampler.ps1`、`probe-common.mjs`、`manifest.mjs`：逐 PID/GPU 计数器采样、
  窗口/GPU 事实端点、证据清单。
- 本目录不改上述文件；`fixture-log-viewport.mjs` 是显式派生副本，差异只在输入行样式与变体哈希断言，
  Host 启动、服务装配、模拟 Device 与原 fixture 相同。

## 候选实现（只改 overscan）

`prepare.mjs` 对 `B-overscan0` / `B-overscan128` 两个独立只读快照副本的已构建 `client.js` 做一次
逐字节替换：

```js
const LOG_OVERSCAN_ROWS = 8;   // 原样
const LOG_OVERSCAN_ROWS = 0;   // ov0
const LOG_OVERSCAN_ROWS = 128; // ov128
```

- 锚点出现次数必须为 1，替换后必须只差这一行；`snapshots/<label>/variant.json` 记录改前/改后
  字节数、SHA256、行号与前后行。
- 其余 163 个快照文件与 `f1630e0` 逐字节一致；`run.mjs` 每轮前后复算全部文件哈希。
- 产品仓库、`client-src`、测试、安装目录均未修改；变体只存在于临时可写快照。

## 复跑（Windows Node 24 / PowerShell 5.1）

以下命令在仓库根目录执行；`node` 指 Windows Node（不是 WSL 里的 Node）。

```powershell
# 1) 导出 B 快照 + overscan 0/128 变体（输出到临时目录，证据只保留 marker/variant）
node scripts/runtime-gpu-log-viewport/prepare.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --out C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-log-viewport `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport `
  --runtime-perf scripts/runtime-perf `
  --node-modules C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\node_modules

# 2) 12 轮矩阵（3 循环 × base/ov0/ov128/repeat；每轮约 50s）
node scripts/runtime-gpu-log-viewport/suite.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --snapshots C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-log-viewport `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport `
  --runtime-perf scripts/runtime-perf

# 3) 汇总 / 版本核对
node scripts/runtime-gpu-log-viewport/summarize.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport
node scripts/runtime-gpu-log-viewport/version-check.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --repo C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport

# 4) 报告写完后生成清单（scripts-manifest + sha256-manifest + 复算校验）
node scripts/runtime-gpu-log-viewport/manifest.mjs `
  --evidence C:\Users\Administrator\orca\workspaces\dsh-io-workbench\gpu-log-viewport\deliverables\evidence\runtime-gpu-log-viewport

# 5) 编码守卫（新文件提交后运行；它读 git ls-files）
node --test test/encoding.test.mjs
```

单轮调试：

```powershell
node scripts/runtime-gpu-log-viewport/run.mjs `
  --config scripts/runtime-gpu-log-viewport/config.json `
  --snapshot C:\Users\Administrator\AppData\Local\Temp\skylight-gpu-log-viewport\snap-B `
  --label B --condition base-ov8 --overscan 8 --content varied `
  --run-name base-ov8-debug `
  --out C:\Users\Administrator\AppData\Local\Temp\gpu-log-viewport-runs `
  --runtime-perf scripts/runtime-perf --interval 500
```

## 每轮阶段与统计窗口

| 阶段 | 说明 | 汇总窗口 |
|---|---|---|
| ready | 壳首屏、窗口可见、1280×820/DPR=1 断言 | — |
| idle | 会话已创建、尚未点击会话行 | 末段约 5s（`idle`） |
| empty-log | 点击会话行、空日志视口 | 停稳后 2s（`empty-log`） |
| feed | Host 模拟串口注入 1000 行（每行 2ms；实测约 15s，含 Host 处理） | 注入完成并 UI 反映 1000 行后 2s（`feed-settle`） |
| top | `scrollTop=0` 停稳 | 3s（`top`） |
| scroll | 40ms/270px 固定步长到底 | 逐帧统计（`scroll`） |
| bottom | 到底后停稳 2s | 3s（`bottom`） |
| screenshots | 所有计时窗口之后 | 不参与内存/帧统计 |

指标：逐 PID/整树 `PrivateMemorySize64`、`WorkingSet64`、GPU 进程 `DedicatedUsage`/`SharedUsage`/
`TotalCommitted`、renderer/browser/Host/utility、CPU 秒差（% 单核）、rAF 帧间隔 p50/p95/max、
空白帧/缺行帧/断行帧、可见行文本 SHA256、painted 区间、滚动轨迹 SHA256、top/bottom 截图 SHA256。

“滚动停稳”的 bottom 窗口是主比较口径；“顶部停稳”、注入后窗口和空闲窗口用于条件增量与上下文。

## 判定规则

- 每个条件 3 次；矩阵按 3 个循环轮转，每个循环内 4 个条件各出现一次。
- 配对差 = 同循环变体 − `base-ov8`；同时给出 3 次的中位/范围。
- 可重复信号 = 3 次配对方向一致 + 条件范围不重叠 + 幅度超过分辨率
  （GPU/整树默认 8 MiB、帧 p95 默认 2 ms、空白/丢行帧默认 1 帧；同时不小于两组观测范围）。
- 内容一致性 = 同循环 `base/ov0/ov128` 的可见文本 SHA 相同、字体/列宽/行高/日志矩形相同；
  overscan 只允许改变 painted 区间。`repeat` 与 `base` 同 overscan，painted 区间应相同、可见文本应不同。
- 轨迹一致性 = 所有轮的 step 目标/实际序列与 max/steps 相同。
- 不满足上述数据有效性时，汇总标记 `data-valid=false`，不进入“有/无信号”的结论。

## 输出

`deliverables/evidence/runtime-gpu-log-viewport/`：

```
run-order.json                 计划/实际顺序、退出码、轮前后噪声、快照与变体摘要
snapshot.json                  快照/变体 commit、tree、archive、client.js 前后 SHA
snapshots/<label>/             .baseline-source.json、version-marker.json、variant.json
runs/<run>/run.json            阶段、feed、滚动摘要、状态摘要、校验、截图元数据
runs/<run>/samples.ndjson      逐 tick 逐 PID 原始采样
runs/<run>/scroll.ndjson       逐 step 目标/实际 scrollTop、逐 rAF painted/visible 区间
runs/<run>/log-states.json     各阶段完整视口状态（含可见行文本）
runs/<run>/facts/*.json        主进程事实（display/window/GPU info/app metrics）
runs/<run>/screenshots/*.png   top/bottom CDP 页面截图
logs/<run>.log                 控制器 stdout/stderr
series/<run>.csv               逐样本逐进程展开
summary.json / summary.md      窗口统计、配对差、重复性、内容/轨迹一致性、信号判定
version-check.json             产品树/快照/worker HEAD 核对
scripts-manifest.json          本目录脚本/配置/共享脚本/报告哈希
sha256-manifest.json           证据包逐文件 SHA256（清单自身不列入）
manifest-verify.json           逐文件复算校验结果
report.sha256.txt              正式报告 SHA256
```

## 已知边界

- `PrivateMemorySize64` 是进程私有提交，不是 RSS/显存；GPU 进程私有与专用/共享显存是两套账，不能相加。
- 滚动是程序化固定步长（40ms/270px），不是真实鼠标滚轮；用于可重复对照，不宣称复现所有用户滚动速度。
- 只测 1000 行、1280×820、DPR=1、单 GPU/单机；不测其他 DPI、窗口尺寸、GPU、>60s soak、真实设备。
- 不削减保留历史、不强关 GPU 加速；`--disable-gpu-rasterization` 等开关只可作机制解释，不是本轮候选。
- 采样间隔 500ms，滚动帧指标来自 rAF；短绘制 trace 只在出现可重复信号后按需补做，本轮默认不抓。
