# 第四批性能采样（release）

环境：Windows 11 / Ryzen Threadripper 1950X / 32 GiB / AMD Radeon R5 430；
release：首次全量 `cargo build --release` **395.5 s**；最终源码增量重建 20.8 s；exe **49,735,680 B**
（含 Rune `tooling`，供 `--frames/--trace`）。
原型是**单进程**（无 Electron 主/渲染进程），所以“前端整树私有内存”= 进程 `PrivateMemorySize64`；
数值不能与 Electron 基线逐项等号，只作为原型冻结前的量级参考。

## 负载与口径

- idle：真实隔离 Host（`--instance=p4`，`SKYLIGHT_HOME=D:\skylight-p4-host\home`，空会话），只读接入，静置 10s。
- stream：fixture Host + 模拟串口 **900 行/s、每行约 1000 字符、33ms 批**（对齐
  `scripts/bench-log-render.mjs` 口径），初始 1,000 行，客户端 2,000 行上限；采样 20s。
  **数据源是等价夹具（Host 协议真实、设备侧模拟）**，不是真实串口。
- scroll：release + tooling，headless `--scene log-2000`、80 次滚轮、600 帧；取 Rune `frame cpu` 统计。
- 启动：窗口可见 = 进程启动到 `MainWindowHandle != 0`（20ms 轮询）；FIRST_SCREEN_MS = 应用
  `on_ready`（首帧提交后）自报。3 次取中位。
- CPU = 进程累计 CPU 秒差 / 墙钟（100% = 单核）；GPU = `GPUProcessMemory` 的 Dedicated/Shared。

## 结果

| 指标 | idle（真实 Host 空） | stream（900 行/s 夹具） |
|---|---|---|
| PrivateMemorySize64（末样本） | **156,704,768 B ≈ 149.4 MiB** | **201,285,632 B ≈ 192.0 MiB** |
| WorkingSet64（末样本） | 166,830,080 B ≈ 159.1 MiB | 212,869,120 B ≈ 203.0 MiB |
| GPU Dedicated | 62,476,288 B ≈ 59.6 MiB | 66,879,488 B ≈ 63.8 MiB |
| GPU Shared | 43,606,016 B ≈ 41.6 MiB | 46,428,160 B ≈ 44.3 MiB |
| CPU（10s / 20s 平均） | **0.0 s → 0%（低于分辨率）** | **4.203 s / 20.612 s = 20.4% 单核** |
| 启动窗口可见（中位 3 次） | **135 ms**（135/135/136） | —（stream 单次 136 ms） |
| FIRST_SCREEN_MS（中位） | **179 ms**（155/179/182） | —（stream 单次 224 ms） |
| 启动后 Private（可见后） | ~180.5 MB | — |

滚动（release + tooling，log-2000，80 次滚轮，600 帧）：

- frame cpu **mean 2.059 ms / p50 1.421 ms / p95 6.890 ms / p99 10.073 ms / max 54.251 ms**；
- 超过 16.67ms 的帧 **1 / 599**；first frame 54.25ms；layout nodes 245、glyphs 1705。
- 原始：`scroll-20261219-033358.err.log`、`scroll-trace-20261219-033358.jsonl`。

## 结论与限制

- 空闲接近零 CPU；持续日志 900 行/s 时约 0.2 核；滚动 p95 6.890 ms、p99 10.073 ms，除首帧外的
  599 帧中仅 1 帧超 16.67 ms（首帧 54.25 ms 不计入），接近 60Hz 预算。
- 数值为单次运行（启动 3 次中位）；未做配对/中位数矩阵，也未覆盖冻结后的逐项回归——第四批统一测时
  按仓库 perf 规则增加重复与异常值处理。
- 单进程内存口径与 Electron 多进程不可直接相加/对比；GPU 计数器是进程维度，不是显存全量。
- stream 的 Host 协议是真实 0.4.0 源码，但设备侧是模拟；不能当作真实串口吞吐结论。
