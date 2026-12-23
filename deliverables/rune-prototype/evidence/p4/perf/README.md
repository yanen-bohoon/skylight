# 第四批性能采样（release；历史数据与人话边界说明）

> 本目录保存第四批（`ed211b1`）的历史原始数据，**不重写历史文件**；本说明按 R3 复核更正
> 当时的口径声明。冻结提交后的同负载交替复测与修正后的工具见 `evidence/r3/`。

环境（第四批记录）：Ryzen Threadripper 1950X / 32 GiB / AMD Radeon R5 430；当时的操作系统
标注为 Windows 11，当前同机 `OSVersion` 实测为 `10.0.19044`（Windows 10 21H2），原标注保留为
历史记录差异，不影响下述口径更正。release：首次全量 `cargo build --release` **395.5 s**；最终
源码增量重建 20.8 s；exe **49,735,680 B**（含 Rune `tooling`，供 `--frames/--trace`）。
原型是**单进程**（无 Electron 主/渲染进程），所以第四批所称“前端整树私有内存”实际只是这一个
Rune 前端进程的 `PrivateMemorySize64`，**不含隔离 Host/fixture Node、也不含任何其它进程**；它
不是整套应用或与 Electron 全进程树可直接对比的数值。

## 负载与口径（按提交脚本复核更正）

- **stream 实际是短行负载**：第四批 `scripts/host-fixture-load.mjs` 使用并（原样）复制
  `scripts/runtime-perf/runtime-perf.config.json` 作为 `RETEST_CONFIG_PATH`，其中
  `input.fillerLength=68`、`input.lineEnding="\r\n"`、`input.lineBytes=80`；`common.mjs` 的
  `inputLine` 生成 `B` + 8 位序号 + 空格 + 68 个 `x` + CRLF = **80 B/行（含 CRLF；去 CRLF 78 字符）**。
  900 行/s 的名义吞吐 = **72,000 B/s**，**不是「约 1000 字符/行」**（1000 B/行时约 900,000 B/s，
  相差 12.5 倍）。脚本在运行时把配置临时写入 `HOME\runtime-perf.json`，没有配置哈希或原始行样本，
  因此按提交脚本只能认 **80 B/行**；不存在可证明当时曾改为长行的证据。**这批 stream 数据只能视为
  「短行负载 80 B/行（名义 72,000 B/s）」的单次参考，不能支持长行等价性能。**
- scope 更正：
  - `PrivateMemorySize64` / `WorkingSet64` 只是 Rune **前端单进程**数值（不含 Host/fixture、不含整树）。
  - `GPUProcessMemory` 的 Dedicated/Shared 是该 PID 的进程计数器，不是全 GPU 显存/利用率；原脚本按
    `Name -like "*pid_<id>*"` 取首个匹配，存在前缀误匹配（例如 `pid_1` 匹配 `pid_10`）风险。
  - CPU 是单进程累计 CPU 秒差 / 墙钟（100% = 单核）。原 `summary-20261219-033328.txt` 的
    `CPU_DELTA_S 4.203` 使用 CSV 末样本之后另行抓取的 end 端点，**该 end 端点值没有写进 CSV**，
    所以仅凭该 CSV 不能独立复原 4.203 s（CSV 末行是 4.90625 s）；这在 R3 修正的采样器里改为把
    end 端点写成 CSV 的最后一行，使 summary 可由 CSV 独立复原。
  - 启动：`MainWindowHandle != 0` 只说明窗口句柄出现，**不证明像素已可见**；原计时创建点在
    `Start-Process` 返回之后（不是进程创建时刻），`FIRST_SCREEN_MS` 是应用 `on_ready`（首帧提交后）
    自报，也不是像素上屏时间。原 135 ms / 179 ms 仅是「Start-Process 返回到句柄非零轮询」与
    `on_ready` 自报的历史数值，**不作启动可见时间或像素可见证明**。
- scroll：第四批 `scroll` 是 **release + tooling 的离屏 headless 运行**（`--scene log-2000`、
  80 次滚轮、600 帧），trace 首行 `"clock":"virtual"`，虚拟时间 `t` 从 0 到 9983.333 ms；其中
  346 个 at-rest 帧被 headless 强制绘制（真实闲窗通常不画）。因此 6.890 ms 是**离屏 headless
  的 CPU 帧耗时（虚拟时钟下的 frame cpu）**，`600 帧 / 2.54 s wall = 236.6 fps` 是离屏批量运行
  的速度，**不是真实显示帧率**；它不是显示帧间隔、不是掉帧率，不能据此推导「接近 60 Hz 预算的
  显示流畅」，也不包含 GPU 上传/呈现（presentation）。
- 隔离边界：第四批实跑发生在第五批（`8f05439`）补隔离护栏、跳过隔离外迁移之前（`p4` 只靠
  `SKYLIGHT_HOME` + `--instance` 管道后缀约定），**不能用第五批源码追溯证明第四批当时绝不外写**；
  本目录历史数据不据此作“绝不外写”结论。
- 只读动作面与 fixture 脚本分开：Rune 原型（当前 `host_source.rs` 白名单）只允许两条只读 RPC
  `host.status`、`sessions.list` 与只读 `/events`、`/serialLog/stream`；`scripts/host-fixture-load.mjs`
  是**测试夹具脚本**，会对隔离 Host 调用 `serial.open` 和 `host.shutdown`/`stop` 等写动作（只作用于
  隔离实例），不属于原型动作面。
- 原始脚本 `scripts/host-fixture-load.mjs` 曾把 `runtime-perf.config.json` 复制成运行时临时配置；
  R3 已改为直接引用持久化配置并记录配置 SHA256、行样本、累计字节与实际吞吐（见 `evidence/r3/`）。

## 结果（历史数值；口径见上）

| 指标 | idle（真实隔离 Host 空） | stream（fixture Host，**短行 80 B/行、名义 72,000 B/s**） |
|---|---|---|
| Rune 前端单进程 PrivateMemorySize64（末样本） | **156,704,768 B ≈ 149.4 MiB** | **201,285,632 B ≈ 192.0 MiB** |
| Rune 前端单进程 WorkingSet64（末样本） | 166,830,080 B ≈ 159.1 MiB | 212,869,120 B ≈ 203.0 MiB |
| 该 PID GPU Dedicated | 62,476,288 B ≈ 59.6 MiB | 66,879,488 B ≈ 63.8 MiB |
| 该 PID GPU Shared | 43,606,016 B ≈ 41.6 MiB | 46,428,160 B ≈ 44.3 MiB |
| CPU（该进程 10s / 20s 平均） | **0.0 s → 0%（低于分辨率）** | **4.203 s / 20.612 s = 20.4% 单核（end 端点未入 CSV 的历史口径）** |
| 启动句柄出现（中位 3 次；非像素可见） | **135 ms**（135/135/136，Start-Process 返回到 MainWindowHandle 非零） | —（stream 单次 136 ms） |
| FIRST_SCREEN_MS（中位；on_ready 自报，非像素上屏） | **179 ms**（155/179/182） | —（stream 单次 224 ms） |
| 启动后 Private（句柄出现后） | ~180.5 MB | — |

滚动（离屏 headless，`log-2000`，80 次滚轮，600 帧，虚拟时钟）：

- frame cpu **mean 2.059 ms（已剔首帧；全体 600 帧均值 2.146 ms）/ p50 1.4205 / p95 6.8904 / p99 10.0726 / max 54.2508 ms**；
- 超过 16.67 ms 的帧 **1 / 599**（剔首帧后；首帧 54.25 ms；346 个 at-rest 帧被强制绘制）；layout nodes 245、glyphs 1705。
- 原始：`scroll-20261219-033358.err.log`、`scroll-trace-20261219-033358.jsonl`。**这不是显示帧间隔/掉帧率，不能推显示流畅。**

## 结论与限制（更正后）

- 历史 stream 数据只支持「**短行 80 B/行、名义 72,000 B/s** 的模拟串口负载下单次采样」这一事实：
  Rune 前端单进程末样本 Private 192.0 MiB、WorkingSet 203.0 MiB、该进程约 20.4% 单核（历史端点口径）；
  不能外推长行 1000 字符负载，也不能与 Electron 多进程/整树数值直接画等号。
- `149.4 / 192.0 MiB` 只是 Rune **前端单进程** Private，不含 Host/整树；`6.89 ms` 是**离屏 headless
  的 CPU 帧耗时**（虚拟时钟、at-rest 帧强制绘制，236.6 fps 不是显示帧率），不是显示帧间隔/掉帧率；
  **不能推导「接近 60 Hz 预算的显示流畅」，也不能估算节省比例。**
- stream 的 Host 协议是真实 0.4.0 源码，但设备侧是模拟；不能当作真实串口吞吐结论。
- 第四批为单次运行（启动 3 次中位）；未做冻结后的重复/配对矩阵。冻结后同负载交替复测见
  `evidence/r3/`，并明确标注负载、进程范围、呈现数据缺口与口径不等价处。
