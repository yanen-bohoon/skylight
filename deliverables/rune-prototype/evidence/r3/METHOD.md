# R3 同负载交替复测方法说明（可复验）

## 1. 环境与冻结物

| 项 | 值 |
|---|---|
| 仓库 / 分支 | `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon` / `rune-recon` |
| 测量冻结提交 | `c0f3457b7dfa4804ebdbf0e78c78ece6ff3dff4e`（「整改 R3：S1 声明更正 + 性能工具（冻结测量点）」；测量时工作区干净、HEAD 等于该提交） |
| Rune release exe | `D:\rune-target\release\rune-skylight-prototype.exe`，49,991,168 B，SHA256 `31f5137b1776b437c8838cb44fc47f75e0665e70319018c27137a7223b1ffa4a`（在冻结提交源码上强制重建：touch `app/src/main.rs` 后 `cargo build --release --target-dir "D:\rune-target"`，exit 0，20.6 s；日志裁剪在 `build/build-release.txt`） |
| Host 快照（两侧共用） | `D:\rune-r3-work\host-snapshot`，由 `scripts/runtime-perf/prepare.mjs --commit c0f3457… --label R3HOST` 从冻结提交导出，只读；tree `af90072434d676de34028055bd2270e5cb1c9008`，archiveSha256 `367756955213675b5604be1eb910e0b7be33a86f877f94749e959194915147cf`，fileCount 163，14 个归属文件与 git blob 逐字节一致；`build/host-snapshot-version-marker.json`。Host 协议为 0.4.0 组合根，另带既有 p5 隔离护栏（`--instance` 管道后缀、隔离实例跳过隔离外迁移）；设备侧仍是 fixture 的模拟 `Device` |
| Electron 侧 | 当前稳定版 0.4.0 **安装版壳**：`C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`，247,711,232 B，SHA256 `4387587ac3aa4124f0fadc2bbb20e6ccdda8cc583542a5e37f871dee61267438`；未用仓库 dev 壳（采用安装版，理由：与 S01–S12 实拍基准同一版本形态；用 `--user-data-dir` + 隔离 `SKYLIGHT_HOME` 附着同一隔离 fixture Host） |
| 负载配置 | `scripts/runtime-perf/runtime-perf.longline.config.json`（持久化），SHA256 `2170567b6b9469b344e4c438a4f67ca9be864e3b72159a8db926612ca3c1e720`；副本与样本在 `load/` |
| 主机 | Windows 10 企业版 LTSC（`OSVersion` 10.0.19044；原 p4 文档写作 Windows 11，R3 证据按实测记录 10.0.19044）；AMD Ryzen Threadripper 1950X（32 逻辑核）；34,227,937,280 B 内存；GPU AMD Radeon R5 430 1920×1080（另有 GameViewer Virtual Display Adapter 无分辨率）；Node v24.15.0（Windows） |

### 负载定义（按 `common.mjs` 的 `lineBytes`）

`inputLine(config, id)` = `B`（1） + 8 位十进制序号（`idWidth=8`） + 空格（1） + 990 个 `x`（`fillerLength=990`） + `\r\n`（2）
= **1002 B/行（含 CRLF）**，去除 CRLF 为 **1000 字符/行**；`charactersExcludingEol=1000`。
按 900 行/s 目标：名义 **900,000 字符/s**、**901,800 B/s（含 CRLF）**；33 ms 批。
样本（完整见 `load/samples.json`；每轮 `load.json` 还带该轮首/中/尾 id）：

- 首 `B00000000 ` + 990×`x` + CRLF（1002 B，SHA256 `c2228b5fbf493d14d59b6436af04bddc9820c3480ae01c6e4f3030fffa1083d0`（见 `load/samples.json`））
- 中/尾随轮次总行数变化（如 `B00009504 …` / `B00019007 …`），格式一致。

### 隔离

每轮独立：

- `SKYLIGHT_HOME = D:\skylight-retest-round-r3-<tag>`（运行后删除）
- profile = `D:\rune-r3-work\profiles\<tag>`（运行后删除），把 `LOCALAPPDATA`、`APPDATA`、`TEMP`、`TMP` 全部指向该 profile；
- Electron 另传 `--user-data-dir=<profile>\ud`、`--remote-debugging-port=0`；
- Rune 设置 `.host-isolated.json`（tool/instance/hostHome/hostEntry/pid 与 Host 匹配），Env `SKYLIGHT_SOURCE=host`、`SKYLIGHT_HOME`、`SKYLIGHT_INSTANCE=r3<tag>`；
- 每轮前后对真实用户目录（`%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`%LOCALAPPDATA%\skylight-cli`、`%LOCALAPPDATA%\dsh-serial-log`、`~/.dsh`）做路径/字节指纹比较，8/8 轮一致（`round.json.isolation.realUserDirsUnchanged=true`）。
- 不设真实设备、不接生产 Host、不重启/升级现有服务；只按本轮启动的 PID 终止自己的进程。

> 测量后工具说明：`suite.mjs` 的 PowerShell OS caption 输出编码前缀、`summarize.mjs` 的 pair 映射/行样本校验/配置显示、
> `perf-p4.ps1 -Mode startup` 的首帧相对时刻换算在测量完成后修正并随证据提交（只影响元数据/汇总呈现/启动工具验证，
> 不改任何原始测量数据与 8 轮采样流程；已保存的 8 轮 `samples.csv`/`round.json` 未改）。`run-round.mjs`、`perf-sampler.ps1`、
> `host-fixture-load.mjs`、持久化配置与 `main.rs` / 冻结 exe 均与冻结提交 `c0f3457…` 一致。

## 2. 每轮流程（`scripts/r3/run-round.mjs`）

1. 启动隔离 fixture Host：`electron.exe scripts/runtime-perf/fixture.mjs`（`ELECTRON_RUN_AS_NODE=1`），
   `RETEST_CONFIG_PATH` **直接指向持久化配置**（不复制临时配置），`RETEST_SNAPSHOT_ROOT=host-snapshot`，
   `RETEST_INSTANCE`：Rune 轮 `r3<tag>`、Electron 轮 `''`（安装版壳的 `ensureHost` 按默认管道/lock 附着）。
   启动时 fixture 按快照 marker 校验 14 个归属文件 SHA256。
2. `POST /rpc serial.open`（`path=BENCH-SIMULATED, baudRate=921600, projectKey=baseline-main, name=log viewport simulated serial`），
   先注入初始 1,000 行（同样来自该配置）。
3. 启动被测应用：
   - **Rune**：直接运行冻结 release exe（无 CLI 参数），等窗口可见且 Rune 帧日志出现 Drawn/Presented 行；静置 3 s。
   - **Electron**：启动安装版壳（`--user-data-dir` 隔离），经 DevToolsActivePort 连接 CDP，等页面 `已连接`；
     若主题非深色则设置 `io-workbench.shell.appearance=dark` 并重载；点击树中会话行，等 `.dsl-log-row` 挂载；
     读取 DOM 状态（`innerWidth/Height=1280×820`、`dpr=1`、`theme=dark`、header 含 `1,000 行`）；静置 3 s。
4. 用 `scripts/r3/window-facts.ps1` 枚举该 PID 的顶层窗口（可见/未 cloak/非空矩形），`SetForegroundWindow` 置前，
   并记录置前前后窗口事实（`window.json`）。
5. 启动 `scripts/perf-sampler.ps1`（500 ms）：
   - 根 PID：前端口（Rune exe / Skylight.exe）、Host 根（fixture Host PID）；
   - 用 `Win32_Process` 父链构建两棵树，前端 / Host / 整树（并集，不重复计）分列；
   - 每行同时写 `t_ms` 与 `epoch_ms`、三类 `private/ws/cpu_s`、三类 GPU Dedicated/Shared（精确 `pid_<PID>_luid_...` 正则匹配并按同 PID 多适配器项求和）、进程数与 pid 列表；
   - 结束由 stop 文件触发，最后写一行 end 端点（同一函数、同一列），因此 CPU 秒差/百分比可由 CSV 首末行独立复原。
6. 流负载 20 s：以 `Date.now()` 墙钟计算目标行 = `floor(elapsed/1000 × 900)`，按 33 ms 节拍把差额（单批 ≤320 行）
   经 IPC `feed` 注入模拟 Device；结束时补齐到当前墙钟目标并记录时间窗。每批记录 `tMs/first/count/deliveredBytes/injectedBytes/startedAt/endedAt`（`load-batches.ndjson`），
   累计字节/吞吐以**生成行 × lineBytes**（精确）为主，同时记录 Host `deliveredBytes` 响应和（受串口缓冲 `pauseReading` 与异步恢复影响，可滞后，均保留）。
7. 结束前静置 1.5 s；停 trace / 停采样器（stop 文件）/ 停应用与 Host / 删除临时目录。

## 3. 帧间隔（真实窗口，不使用离屏 trace）

### Rune 侧

- 应用新增 env-gated 观测：仅当 `SKYLIGHT_R3_FRAME_LOG=<path>` 时注册 `App::on_frame_encoded` 与 `App::on_frame_presented`
  并把 CSV 行 flush 到文件；未设该变量时不打开文件、不注册回调。列：
  `kind,seq,epoch_ms,elapsed_ms,outcome,started_ms,at_ms,update_ms,encode_ms,present_returned_ms,target_ms,presented_ms,refresh_hz,exec,pacing,drawable`。
- `presented_ms` = `FramePresented::presented_at()` 相对进程启动的毫秒；在 Windows 上来自 Rune 的 DXGI FrameStatistics 实际扫描输出时间戳
  （`crates/rune-host/src/window/win32/present_time.rs`：`IDXGISwapChain::GetFrameStatistics`/`GetFrameStatisticsMedia` 的 `SyncQPCTime` 映射到 monotonic Instant）。
  拿不到时间戳的帧 `presented` 记为 `none`（缺口如实记录；本轮 4/4 轮覆盖率为 100%）。
- 测量窗口：挑 `outcome=Drawn` 且 `epoch_ms ∈ [streamStartEpoch, measureEndEpoch]` 的 `enc` 行，取对应 `seq` 的 `pres` 行；
  按 seq 顺序计算相邻 `presented_ms` 差值（`intervalsMs`）。另报 `encodedIntervalMs`（`at_ms` 差值；提交间隔，辅助）和
  `frameCpuWorkMs`（`update_ms + encode_ms`；CPU 工作耗时，不含 GPU/呈现）。
- 启动生命周期：`ready`（`on_ready`）与首 `Drawn`/首 `presented_ms`，用于工具验证，不参与配对对比。

### Electron 侧

- 在 20 s 流开始前启动 CDP `Tracing.start`（`options=record-as-much-as-possible`, `transferMode=ReportEvents`），类别：
  `toplevel,cc,viz,gpu,blink,devtools.timeline,benchmark,disabled-by-default-devtools.timeline.frame,disabled-by-default-display.framedisplayed`；
  静置结束立即 `Tracing.end` 并等待 `Tracing.tracingComplete`。
- 从流式 `Tracing.dataCollected` 中保留 `Display::FrameDisplayed`（Chromium viz 显示合成器在真实窗口呈现完成时发出；
  非虚拟时钟/离屏 headless），并同时统计 `DrawFrame`、`DCompPresenter::Present`、`Display::DrawAndSwap` 以交叉核对。
  本轮各轮 `DrawFrame == DCompPresenter::Present == Display::DrawAndSwap ==` 原始 `Display::FrameDisplayed` 计数（217/214/212/213）。
- 同一 `ts_us` 的重复 `Display::FrameDisplayed` 事件（各轮 5/3/1/2 条）去重后作为帧时刻（否则产生 0 ms 间隔）；
  原始事件计数仍在 `trace-summary.json.eventCounts`。提取的逐帧时间戳/间隔保存为 `electron-frames.csv`（`ts_us/ts_ms/interval_ms`）；
  完整 trace 体积大（探针约 21 MB/6 s）未入仓，可按脚本重采。
- 时间窗：trace 覆盖 20 s 流 + 1.5 s settle（`Tracing.start` 在流开始前约 150 ms）；`Display::FrameDisplayed` 受 60 Hz 显示刷新量化（约 16.666 ms 倍数）。
- 口径注意：Electron 客户端 `DATA_NOTIFY_INTERVAL_MS=100`（`client-src/lib/model-constants.js:63`）使日志重绘最多约 10 fps；
  Rune 原语按 Host 事件驱动；这是被测实现差异，不能把两者帧间隔差当作等价渲染成本差。两侧仪器开销也不同（Chromium tracing vs 应用回调）。

## 4. 配对、统计与复算

- 顺序：4 对，第 1/3 对 Electron→Rune，第 2/4 对 Rune→Electron（`run-order.json` 记录 plan/order、每轮起止、退出码、噪声前后、所有脚本/配置/exe/快照哈希）。
- 8 轮全部成功（exit=0，errors=0，warnings=0）；每轮间隔 2 s；所有采样轮与帧均保留，不删异常值。
- `scripts/r3/summarize.mjs`：
  - 每版指标取中位数并给 `[min,max]`、n=4；
  - 同 pair 内配对差 = Rune − Electron，报告中位 `[min,max]` 与方向一致性；
  - **独立复算**：从每轮 `samples.csv` 重新解析首/末行计算 CPU 差值/% 与末行内存，与 `round.json`/`summary` 完全一致（8/8 `csvMatchesDeclared=true`）。
- 所有结果不生成“节省比例”结论；不据帧间隔推 60 Hz 显示流畅。

## 5. 复跑命令（Windows Node）

```powershell
# 1) 在冻结提交上构建 release（工作区干净、HEAD=c0f3457…）
cd deliverables\rune-prototype\app
cargo build --release --target-dir "D:\rune-target"

# 2) 从冻结提交导出只读 Host 快照（输出目录须为空）
cd ..\..\..
node scripts\runtime-perf\prepare.mjs --commit c0f3457b7dfa4804ebdbf0e78c78ece6ff3dff4e --label R3HOST ^
  --out D:\rune-r3-work\host-snapshot --node-modules C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\node_modules

# 3) 4 对 AB/BA/AB/BA（8 轮，约 5 分钟）
node deliverables\rune-prototype\scripts\r3\suite.mjs ^
  --out deliverables\rune-prototype\evidence\r3\rounds ^
  --snapshot D:\rune-r3-work\host-snapshot ^
  --exe D:\rune-target\release\rune-skylight-prototype.exe ^
  --freeze c0f3457b7dfa4804ebdbf0e78c78ece6ff3dff4e --pairs 4 --duration 20 --settle-ms 1500

# 4) 汇总（中位数/配对差/CSV 独立复算）
node deliverables\rune-prototype\scripts\r3\summarize.mjs ^
  --rounds deliverables\rune-prototype\evidence\r3\rounds ^
  --summary-dir deliverables\rune-prototype\evidence\r3

# 5) 单轮调试 / 工具
node deliverables\rune-prototype\scripts\host-fixture-load.mjs --config scripts\runtime-perf\runtime-perf.longline.config.json ^
  --home D:\skylight-retest-round-r3-loadtest --instance r3loadtest --duration 20 --stats-out D:\rune-r3-work\load.json
powershell -File deliverables\rune-prototype\scripts\perf-p4.ps1 -Mode startup -OutDir D:\rune-r3-work\perf-r3
```

## 6. 已知不等价 / 缺口

1. **进程范围**：Electron 前端 = 5 个进程的树（browser/renderer/GPU/utility 等，pid 列表见每轮 CSV 末列）；Rune 前端 = 单进程；
   Host = 独立 fixture Host 进程树（本轮 1 个 `electron.exe` run-as-node）；整树 = 两者的并集。不是同进程数或同架构对比。
2. **实现差异**：Electron 客户端把日志发布节流到 100 ms（约 10 fps 上限），Rune 按 Host 事件重绘（叠加 GPU/DXGI 呈现节奏）；
   两者帧间隔的差异包含该实现差异，不应单独归因于渲染后端。
3. **仪器差异**：Rune 用应用内 DXGI `on_frame_presented` 回调（env-gated）；Electron 用 Chromium CDP Tracing 的 `Display::FrameDisplayed`；
   两者都测量真实窗口呈现完成时间，但采集机制/开销不同，不是同等插桩。Electron 完整 trace 未保存到仓库（保留提取 CSV 与事件计数）。
4. **GPU**：`GPUProcessMemory` 是逐 PID 计数器（对同一 PID 的多适配器项求和），不是全 GPU 显存/利用率；Electron 前端求和 5 个 PID，Rune 只有 1 个 PID；GPU Shared 在 Rune 轮更高、Dedicated 更低，不能合并为单一“GPU 占用”。
5. **负载设备侧**：同一真实 Host 组合根 + 模拟 `Device`（`BENCH-SIMULATED`），不是物理串口/真实吞吐；`deliveredBytes` 响应和在 Host 串口缓冲暂停时滞后，累计字节/吞吐以生成行×lineBytes 计，两者均留档。
6. **其它**：未测长时 soak、4K/高 DPI、多显示器、真实设备、联网/签名打包；未做启动的配对统计（仅修正工具/文档）；未做 Standards 2 的 `main.rs`/`host_source.rs` 拆分。
