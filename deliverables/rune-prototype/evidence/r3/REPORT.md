# R3 整改报告：S1 声明更正 + 性能工具 + 冻结后同负载交替复测

- 分支：`rune-recon`
- 测量冻结提交（本批先提交，随后只测该冻结 exe）：`c0f3457b7dfa4804ebdbf0e78c78ece6ff3dff4e`（「整改 R3：S1 声明更正 + 性能工具（冻结测量点）」）
- 本报告所在提交（证据提交）：见 `git log -1 --format=%H -- deliverables/rune-prototype/evidence/r3/REPORT.md`；提交信息「整改 R3：S1 声明更正 + 性能工具 + 同负载交替复测」
- 实测环境：Windows 10 企业版 LTSC（`OSVersion 10.0.19044`；原文档写作 Windows 11，本批证据按实测记录）、
  AMD Ryzen Threadripper 1950X（32 逻辑核）、34,227,937,280 B 内存、AMD Radeon R5 430 1920×1080、Node v24.15.0（Windows）。
- 不合并 `main`、不替换安装、不接真实设备/私钥/生产数据、不重启生产 Host；所有实跑使用隔离 `SKYLIGHT_HOME` +
  隔离 profile/user-data-dir；每轮真实用户目录前后指纹一致。

## 0. 结论摘要

1. **S1 负载口径已更正**：第四批 stream 提交脚本实际是 **80 B/行（含 CRLF，去 CRLF 78 字符）**、900 行/s 名义
   **72,000 B/s**，不是「约 1000 字符/行」。历史 `p4` 文档（`evidence/p4/REPORT.md`、`evidence/p4/perf/README.md`、
   `REPORT-第四单元.md`、`FINAL-DELIVERY.md`、`03-原型实施计划.md`）全部改正并标明「历史短行数据，不能支持长行等价」。
   同时改正：149.4/192.0 MiB 只是 Rune **前端单进程** Private（不含 Host/整树）；6.890 ms 是**离屏 headless
   的 CPU 帧耗时**（虚拟时钟、at-rest 帧强制绘制，236.6 fps 不是显示帧率），不是显示帧间隔/掉帧率，不能推导
   「接近 60 Hz 预算的显示流畅」或估算节省比例；历史 CPU end 端点未写入 CSV；`MainWindowHandle != 0` 不证明像素可见；
   GPU 是该 PID 计数器不是全 GPU；p4 隔离在 p5 护栏之前，不能用 p5 源码追溯证明 p4 不外写；原型只读（两条 RPC 白名单）
   与 fixture 脚本写动作分开描述。
2. **性能工具已修正/新增**：新增 `perf-sampler.ps1`（进程树前端/Host/整树分列 + GPU 精确 PID + CSV 首末行同源端点），
   `perf-p4.ps1` 重写接入（startup 用进程创建时刻/窗口事实/帧 presented，不用 MainWindowHandle）；新建持久化长行配置
   `scripts/runtime-perf/runtime-perf.longline.config.json`（900 行/s、1000 字符/行、1002 B/行含 CRLF，SHA256
   `2170567b…`）；`host-fixture-load.mjs` 改为直接引用持久化配置并记录配置哈希、首/中/尾行样本、累计字节、实际吞吐、
   时间窗；Rune 应用加 env-gated 真窗口帧日志（不设 env 时零影响）。
3. **冻结后同负载交替复测完成**：4 对 AB/BA/AB/BA = 8 轮全部成功（冻结 exe `31f5137b…`，49,991,168 B；Host 快照从
   冻结提交导出；两侧同一持久化负载配置/同一隔离 fixture Host，每轮实际 899.8–899.9 行/s、901,605–901,710 B/s）。
   8 轮原始 CSV、逐轮 load/round/trace 摘要、独立复算校验全部在 `evidence/r3/`。主要中位数（4 轮，保留异常值）：

   | 指标（中位 [min,max]） | Electron 0.4.0 安装版 | Rune 冻结 release | 配对差 Rune−Electron 中位 [min,max] |
   |---|---|---|---|
   | 前端 Private（末样本） | 560,265,216 B [552,890,368, 580,501,504] | 215,908,352 B [214,618,112, 218,505,216] | −344,997,888 B [−361,996,288, −336,990,208]，4/4 Rune<Electron |
   | Host Private（末样本） | 148,447,232 B [116,555,776, 159,604,736] | 156,778,496 B [153,595,904, 163,344,384] | +10,108,928 B [−6,008,832, +43,233,280]，方向混合 |
   | 整树 Private（末样本） | 712,263,680 B [673,304,576, 729,145,344] | 372,037,632 B [369,512,448, 381,849,600] | −339,384,320 B [−353,873,920, −298,897,408]，4/4 Rune<Electron |
   | 整树 CPU（% 单核） | 67.52 [60.23, 76.04] | 48.84 [46.55, 51.20] | −19.455 个百分点 [−24.84, −12.13]，4/4 Rune<Electron |
   | 前端 CPU（% 单核） | 59.44 [53.69, 68.26] | 42.45 [40.37, 45.06] | −17.505 个百分点 [−23.20, −12.30]，4/4 Rune<Electron |
   | 前端 GPU Dedicated（精确 PID 和） | 174,020,608 B [173,502,464, 192,491,520] | 66,846,720 B [66,813,952, 66,945,024] | −107,173,888 B [−125,546,496, −106,688,512] |
   | 前端 GPU Shared（精确 PID 和） | 20,557,824 B [20,557,824, 20,758,528] | 45,871,104 B [45,314,048, 47,542,272] | +25,313,280 B [+24,756,224, +26,783,744] |
   | 真实窗口帧间隔中位 | 116.629 ms [100.076, 116.640] | 49.992 ms [49.989, 49.996] | −66.637 ms [−66.651, −50.080]，4/4 Rune<Electron |
   | 真实窗口帧间隔 p95 | 150.065 ms [150.046, 150.189] | 66.634 ms [50.091, 66.691] | −83.484 ms [−99.972, −83.377] |
   | 帧间隔 max（异常值保留） | 524.999 ms [516.642, 533.327] | 766.637 ms [466.667, 1016.619] | +241.653 ms [−66.611, +499.900]，方向混合 |

   **不给「节省比例」结论**；以上只是同机、同负载、交替配对的中位数/配对差。口径不等价（进程数/架构/节流/插桩差异、
   GPU 为逐 PID 计数器、帧间隔仪器不同）见 §4.5；细节汇总见 `evidence/r3/summary.md` / `summary.json`。
4. **测试**：cargo `29 passed / 0 failed`（readonly 4/4、overflow 1/1）；Node 定向 10+6+65 全绿；npm 全量见 §5
   （既有 4 红无新增，详见 `tests/npm-test.txt`）。

---

## 1. 专家复核项逐条：复核原文 → 处理 → 证据 → 保留边界

### 1.1 S1：第四批 stream 不是「约 1000 字符/行」

- **复核原文**：`scripts/host-fixture-load.mjs:15` 使用 runtime-perf 配置、`:32–34` 直接复制、`runtime-perf.config.json:19` `fillerLength=68`、
  `:21` `lineBytes=80`、`common.mjs:43` 生成 80 B（含 CRLF）/78 字符；`README.md:12`、`REPORT.md:77`、`FINAL-DELIVERY.md:186`
  声称 900 行/s、约 1000 字符/行；900 行/s 名义 72,000 B/s，不是 900,000 B/s；无配置哈希/行样本；应更正文档并补
  持久化配置/行样本/累计字节/实际吞吐/时间窗。
- **处理**：
  - 更正文中 `evidence/p4/perf/README.md`（重写口径/结果/限制）、`evidence/p4/REPORT.md`（§2 边界与 §3 表）、
    `REPORT-第四单元.md`（§性能表）、`FINAL-DELIVERY.md`（§③ 性能表与 §④）、`03-原型实施计划.md`（§0.2 摘要）、
    `app/README.md`（性能骨架说明）。全部明确「历史第四批 stream 是短行 80 B/行、名义 72,000 B/s，不能支持长行等价」。
  - 新建持久化配置 `scripts/runtime-perf/runtime-perf.longline.config.json`：`fillerLength=990`、`lineBytes=1002`、
    `charactersExcludingEol=1000`，每行 = `B` + 8 位序号 + 空格 + 990×`x` + CRLF；900 行/s 名义 900,000 字符/s / 901,800 B/s。
    配置副本、哈希、行样本在 `evidence/r3/load/`（`runtime-perf.longline.config.json`、`config.sha256.txt`、
    `samples.json` 含首/中/尾样本与 SHA256）。
  - 重写 `deliverables/rune-prototype/scripts/host-fixture-load.mjs`：`--config` 直接引用持久化配置（不再写
    `HOME\runtime-perf.json` 临时副本）；输出 `--stats-out` JSON 含配置路径/哈希、Host 快照归属、首/中/尾行样本与哈希、
    初始/流累计行与字节、实际行/s 与 B/s、流时间窗、批次数/批哈希；`deliveredBytes` 与生成字节分别记录并注明
    Host 串口缓冲暂停的影响。
- **证据**：上述文档与脚本；`evidence/r3/load/{runtime-perf.longline.config.json,config.sha256.txt,samples.json,throughput.json}`；
  8 轮 `rounds/*/load.json`、`load-batches.ndjson`；`summary.json.validation`（配置哈希唯一、行样本格式/首行一致、
  实际速率 880–915/s）；`summary.md` §1 负载行/s = 899.9 [899.9,899.9]（两侧）、B/s = 901,685 / 901,670。
- **保留边界**：历史 p4 原始 CSV/trace/summary 文件未改（只改说明与 SHA256SUMS 对应行）；历史 p4 数值只作短行单次参考。
  长行复测是本批新数据（§4），不是对历史 p4 数值的“换算”。

### 1.2 口径：149.4/192.0 MiB、6.89 ms、236.6 fps、60 Hz、节省比例

- **复核原文**：149.4/192.0 MiB 只计前端进程；6.89 ms 是离屏 headless CPU 帧耗时（虚拟时钟、at-rest 帧强制绘制，
  236.6 fps 不是显示帧率），不是显示帧间隔/掉帧率；不能推「接近 60 Hz 预算的显示流畅」；不能估算节省比例。
- **处理**：
  - 文档全部改为「Rune 前端单进程 Private」（不含 Host/整树）；重算说明保留全体 600 帧均值 2.146 ms / 剔首帧 2.059 ms、
    p50 1.4205 / p95 6.8904 / p99 10.0726 / max 54.2508 ms、346 at-rest 帧；明确离屏 headless、虚拟时钟；删除
    「接近 60Hz 预算」结论；不出现节省比例。
  - 性能工具/R3 对比按进程范围拆列，不再用“整树/单进程”混称；R3 汇总禁止输出节省比例，并注明口径不等价。
- **证据**：`evidence/p4/REPORT.md`、`evidence/p4/perf/README.md`、`REPORT-第四单元.md`、`FINAL-DELIVERY.md`、
  `03-原型实施计划.md`；`evidence/r3/summary.md` §1/§2/§4。
- **保留边界**：历史 6.89 ms 仍可作为“第四批离屏 headless CPU 帧耗时”事实保留，不能改称显示帧间隔；R3 新测真实窗口帧
  间隔见 §4.4（仪器与窗口见说明），也不据此下 60Hz 流畅或节省比例结论。

### 1.3 其他复核指出的表述

- **CPU 端点未留原始值**：`perf-p4.ps1:108` 在 CSV 末样本外另取 end CPU，4.203 不能由 CSV 复原。
  → 重写 `perf-sampler.ps1` 在 CSV 末行写 end 端点（同函数/同列）；`perf-p4.ps1` 与 `r3` 汇总均由 CSV 首末行复原；
  `summarize.mjs` 独立从每轮 `samples.csv` 重算并与 round.json 逐轮核对（8/8 `csvMatchesDeclared=true`）。历史
  p4 PDF/README 已说明 4.203 不可仅凭 CSV 复原，历史文件保留。
- **进程范围/整树**：`perf-p4.ps1` 旧版只 Get-Process 前端 PID、无进程树。→ 新采样器按 `Win32_Process` 父链枚举
  前端树与 Host 树并集；CSV 分列 `frontend_*` / `host_*` / `tree_*` 的 Private/WS/CPU/GPU/进程数/pid 列表。
- **GPU 首个匹配**：旧 `Where-Object Name -like "*pid_$id*" | Select -First 1` 有前缀误匹配。→ 新采样器用
  `^pid_(\d+)_luid_0x..._phys_\d+$` 精确提取 PID，同 PID 多适配器项求和；文档明确是 PID 计数器不是全 GPU。
- **启动计时点/像素可见**：旧在 Start-Process 返回后计时、以 MainWindowHandle 非零为可见。→ `perf-p4.ps1 -Mode startup`
  改用 `Win32_Process.CreationDate`（进程创建时刻），用 `EnumWindows` 取可见且未 cloak 的非空窗口矩形并单独报告；
  `PIXEL_VISIBILITY` 仅当 Rune `on_frame_presented` 给出真实 presented 时间戳才 `CONFIRMED_BY_FIRST_PRESENT_TIMESTAMP`，
  否则 `UNDETERMINED_NO_PRESENT_TIMESTAMP`；`FIRST_SCREEN_MS_ON_READY` 与 `WINDOW_MAPPED_MS` 分开。历史 p4 文档已改正
  “可见”措辞（135/179 ms 不是像素可见证明）。工具运行记录见 `evidence/r3/tools/`。
- **p4 隔离在 p5 护栏之前**：文档补充说明 p4 只靠 `SKYLIGHT_HOME` + `--instance` 约定，不能用 p5 源码追溯证明
  p4 绝不外写；p4 历史“用户数据前后一致”只说明前后指纹一致。R3 每轮在隔离 `SKYLIGHT_HOME` + 隔离
  `LOCALAPPDATA/APPDATA/TEMP/TMP` 下运行，Host 快照带 p5 护栏；真实用户目录前后指纹 8/8 一致。
- **原型只读 vs fixture 脚本写动作**：文档明确分开：Rune 原型白名单仅 `host.status`、`sessions.list` + 只读 WS 流；
  `host-fixture-load.mjs`、`r3/run-round.mjs` 作为隔离测试夹具会调用 `serial.open` 建立模拟会话、结束时
  `host.shutdown`/stop（仅作用于隔离 Host），不属原型动作面。R1 只读守卫 4 条单测本次复跑通过。
- **img-diff 热图/掩膜口径**：核对 R2 实现 `scripts/img-diff.py`：`--mask` 按位图并集计数（重叠不重复、越界裁剪），
  热图为相同像素压暗 20% + 差异纯红，`scripts/test-img-diff.py` 单测覆盖；本次复跑 13 passed（`evidence/r3/tools/python-img-diff.txt`）。
  无需再改；旧 p1p2/p3 报告未改（历史记录），03 计划 §4.1 已是修正口径。

### 1.4 Standards 轴 1（性能方法不满足可比约定）

- **复核原文**：`03-原型实施计划.md:190` 要求 900 行/s、1000 字符/行与 perf profile；`D:/rune-vendor/AGENTS.md:58`
  要求 perf profile、交替配对、保留异常值、中位数、说明 headless 缺失面；p4 实际 release headless、单次、未冻结后重复；
  不能提升为同负载性能/显示流畅验收；整改：先修声明；冻结 SHA/二进制/配置、成对重复采样并保存端点、Host/UI 范围与
  presentation 数据。
- **处理**：本批按任务拆成“先声明更正 + 工具修正（冻结提交）→ 再对冻结 exe 做交替配对复测（证据提交）”；冻结提交
  `c0f3457…`、exe SHA256、持久化配置 SHA256、Host 快照 SHA/commit、8 轮原始 CSV、配对中位数、保留异常值、真实窗口
  presentation 数据（Rune DXGI `presented_at` / Electron CDP viz `Display::FrameDisplayed`）全部落盘；不删离群值；
  不用离屏 trace 冒充分帧；Headless 缺失面（GPU 上传/呈现/真实显示的差异）在报告明确说明。
- **证据**：§3/§4、`evidence/r3/{METHOD.md,summary.md,summary.json,rounds/,build/,load/}`。
- **保留边界**：只做了单机单 GPU/1280×820/DPR1/20s 窗口；未做更长 perf profile/soak/4K/高 DPI；两版仪器/进程结构不等价
  （§4.5），故结论只限本表与原始数据。

### 1.5 Standards 轴 2（`main.rs` 拆分/状态投影）

- **复核原文**：`app/src/main.rs:46` State 汇聚多面、2009 行；`host_source.rs` 重复 JSON 投影；维护建议。
- **处理**：按本批任务约定（“本批只做 S1 + Standards 1（性能）；Standards 2 后续批”）未拆分；未做架构改动，
  只按性能需要给 `main.rs` 加 env-gated `R3FrameLog` 辅助（未设 env 时无文件/回调）。
- **证据/保留边界**：`cargo test` 29 pass；后续批按建议拆展示/日志模型/Host 适配并复验只读/溢出/配对图。

---

## 2. B：性能工具修正清单

| 文件 | 改动 |
|---|---|
| `deliverables/rune-prototype/scripts/perf-sampler.ps1`（新） | 共享采样器：`Win32_Process` 父链枚举前端树/Host 树/并集；CSV 列 `t_ms,epoch_ms,frontend_private,frontend_ws,frontend_cpu_s,host_private,host_ws,host_cpu_s,tree_private,tree_ws,tree_cpu_s,frontend_gpu_dedicated,frontend_gpu_shared,host_gpu_dedicated,host_gpu_shared,tree_gpu_dedicated,tree_gpu_shared,frontend_process_count,host_process_count,frontend_pids,host_pids`；GPU 精确 `^pid_(\d+)_luid_...` 按 PID 求和；结束写同源 end 行；支持 `-StopFile` 优雅收尾 |
| `deliverables/rune-prototype/scripts/perf-p4.ps1`（重写） | idle/stream 接入 `perf-sampler.ps1`；summary 只由 CSV 首末行计算 `frontend/host/tree` CPU 秒差与 %，并输出原始首/末行；`-Mode scroll` 标 `SCOPE offscreen headless; NOT_DISPLAY_FRAME_INTERVAL`；`-Mode startup` 用 `Win32_Process.CreationDate` + `EnumWindows` 可见/未 cloak 矩形 + Rune frame log 首 presented/首 encoded + `PIXEL_VISIBILITY` 判定；自动读隔离标记的 instance/pid |
| `scripts/runtime-perf/runtime-perf.longline.config.json`（新） | 持久化长行配置：`fillerLength=990`、`lineBytes=1002`、1000 字符/行（不含 CRLF），`loadProfile` 记录 900 行/s、33ms、初始 1000、20s、名义 900,000 字符/s / 901,800 B/s |
| `deliverables/rune-prototype/scripts/host-fixture-load.mjs` | 直接引用 `--config`（默认持久化长行配置），不再复制临时配置；`--stats-out` 写配置路径/SHA256、首/中/尾行样本/哈希、累计行/字节（生成与响应）、实际行/s 与 B/s、时间窗、批次数/哈希；支持 `--snapshot` 与按 marker 标签；写隔离标记 |
| `deliverables/rune-prototype/app/src/main.rs` | env-gated `SKYLIGHT_R3_FRAME_LOG`：仅设置时注册 `on_frame_encoded`/`on_frame_presented` 写 CSV（`kind,seq,epoch_ms,elapsed_ms,outcome,started_ms,at_ms,update_ms,encode_ms,present_returned_ms,target_ms,presented_ms,refresh_hz,exec,pacing,drawable`）与 `ready` 行；不设 env 时零文件/零回调；其余行为不变 |
| `deliverables/rune-prototype/scripts/r3/{run-round.mjs,suite.mjs,summarize.mjs,window-facts.ps1}`（新） | 隔离单轮执行（启动 fixture Host/app、初始 1000、流 20s、采样、真实窗口帧采集、清理）；4 对 AB/BA 编排；中位数/配对差/独立 CSV 复算汇总；窗口事实/置前 |
| `deliverables/rune-prototype/scripts/capture-*.mjs` | 检查：`capture-flash/overlays` 为 flash 场景把配置改慢写临时文件（非性能采样，已有独立脚本与阶段证据）；本批未改；性能路径（`host-fixture-load`/`r3`）不再出现运行时复制配置。`capture-dpi/refs` 直接引用持久化 `runtime-perf.config.json` |

`evidence/p4/SHA256SUMS.txt` 已同步更新（因 `evidence/p4/REPORT.md` 与 `perf/README.md` 更正），复算 32/32 OK；
`evidence/p4/perf/` 下历史原始 CSV/trace/summary 未改动。

---

## 3. 冻结提交与构建（测量对象）

- 冻结提交：`c0f3457b7dfa4804ebdbf0e78c78ece6ff3dff4e`，提交信息「整改 R3：S1 声明更正 + 性能工具（冻结测量点）」；
  提交后 `git status --short` 为空；测量开始时仓库 HEAD 等于该提交（`rounds/run-order.json.repoHeadAtStart`）。
- release 构建（冻结源码上强制重建）：`cargo build --release --target-dir "D:\rune-target"`，exit 0，20.6 s；
  exe `D:\rune-target\release\rune-skylight-prototype.exe`，49,991,168 B，SHA256
  `31f5137b1776b437c8838cb44fc47f75e0665e70319018c27137a7223b1ffa4a`；证据 `build/build-release.txt`。
- Host 快照：`scripts/runtime-perf/prepare.mjs --commit c0f3457… --label R3HOST --out D:\rune-r3-work\host-snapshot`；
  commit/tree/archive SHA 见 `build/build-release.txt` 与 `build/host-snapshot-version-marker.json`；快照只读；
  14 个归属文件与 git blob 逐字节一致，163 文件哈希清单在快照 `.baseline-source.json`（临时目录，不入仓）。
> 测量后仅修正非测量性工具细节并随证据提交：`suite.mjs` 的 PowerShell UTF-8 输出前缀（OS caption 元数据）、
> `summarize.mjs` 的 pair 字段映射/行样本校验（汇总呈现）、`perf-p4.ps1 -Mode startup` 解析首帧相对时刻的换算
> （仅工具验证，未用于 R3 8 轮测量流程）；原始 CSV/round 数据未改，`run-round.mjs`、`perf-sampler.ps1`、持久化配置、
> `main.rs`/冻结 exe 与冻结提交一致。

- Electron 安装版：`C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`，247,711,232 B，
  SHA256 `4387587ac3aa4124f0fadc2bbb20e6ccdda8cc583542a5e37f871dee61267438`（0.4.0 稳定安装版；未用 dev 壳）。

---

## 4. C：冻结后同负载交替复测

### 4.1 轮次与有效性

- 4 对、8 轮串行交替：pair1 Electron→Rune、pair2 Rune→Electron、pair3 Electron→Rune、pair4 Rune→Electron
  （AB/BA/AB/BA）；轮间 2 s；每轮独立隔离 Host/home/profile；全部 exit=0、errors=0、warnings=0。
- 校验（`summary.json.validation`）：8/8 轮完成；CSV 独立复算一致 8/8；配置哈希唯一；
  行样本格式/长度有效且首行一致；真实用户目录前后不变；实际行速率均在 880–915/s。
- 每轮原始文件：`rounds/<tag>/{samples.csv,load.json,load-batches.ndjson,round.json,window.json,rune-frames.csv | electron-frames.csv,trace-summary.json,app.*.log,host.*.log}`；
  编排/环境/哈希在 `rounds/run-order.json`；汇总在 `summary.json` / `summary.md`；方法在 `METHOD.md`。

### 4.2 负载与吞吐（两侧每轮）

| 轮 tag | app | 生成行（流窗口） | 实际行/s | 实际 B/s（含 CRLF） | 生成字节总计（含初始 1000 行） | 流时间窗 ms |
|---|---|---|---|---|---|---|
| p1-1-electron | Electron | 18008 | 899.86 | 901,659.8 | 19,046,016 | 20012 |
| p1-2-rune | Rune | 18015 | 899.805 | 901,604.8 | 19,053,030 | 20021 |
| p2-1-rune | Rune | 18020 | 899.875 | 901,674.9 | 19,058,040 | 20025 |
| p2-2-electron | Electron | 18004 | 899.885 | 901,684.8 | 19,042,008 | 20007 |
| p3-1-electron | Electron | 18013 | 899.885 | 901,684.9 | 19,051,026 | 20017 |
| p3-2-rune | Rune | 18036 | 899.91 | 901,710.0 | 19,074,072 | 20042 |
| p4-1-rune | Rune | 18009 | 899.865 | 901,664.8 | 19,047,018 | 20013 |
| p4-2-electron | Electron | 18005 | 899.89 | 901,689.8 | 19,043,010 | 20008 |

- 两侧同一配置/同一算法/同一实际速率（差 ≤0.1 行/s）；首/中/尾行样本见各轮 `load.json`（格式均为 1000 字符 + CRLF = 1002 B）。
- 生成字节精确 = 行数 × 1002；Host `deliveredBytes` 响应之和另存于 `load.json`（因串口缓冲暂停后的异步恢复可在若干
  批响应外发生，故它可低于生成字节；两侧都保留以证明未把 Host 侧缺口当 0）。

### 4.3 对比表（中位数 [min,max]，n=4；异常值保留；配对差 = 同 pair Rune − Electron）

| 指标 | Electron 稳定 0.4.0 安装壳 | Rune 冻结 release | 配对差中位 [min,max]；方向 |
|---|---|---|---|
| 前端 Private（末样本） | 560,265,216 B [552,890,368, 580,501,504] | 215,908,352 B [214,618,112, 218,505,216] | −344,997,888 B [−361,996,288, −336,990,208]；4/4 R< |
| Host Private（末样本） | 148,447,232 B [116,555,776, 159,604,736] | 156,778,496 B [153,595,904, 163,344,384] | +10,108,928 B [−6,008,832, +43,233,280]；混合 |
| 整树 Private（末样本） | 712,263,680 B [673,304,576, 729,145,344] | 372,037,632 B [369,512,448, 381,849,600] | −339,384,320 B [−353,873,920, −298,897,408]；4/4 R< |
| 前端 WorkingSet | 682,231,808 B [679,854,080, 682,921,984] | 220,467,200 B [212,979,712, 229,462,016] | −460,920,832 B [−469,831,680, −452,190,208]；4/4 R< |
| Host WorkingSet | 127,186,944 B [92,897,280, 137,187,328] | 133,748,736 B [128,147,456, 140,922,880] | +9,392,128 B [−9,039,872, +42,364,928]；混合 |
| 整树 WorkingSet | 807,940,096 B [775,708,672, 820,109,312] | 353,773,568 B [342,011,904, 370,384,896] | −443,095,040 B [−478,097,408, −427,466,752]；4/4 R< |
| 前端 CPU 秒差 / % 单核 | 15.469 s [13.844, 18.500] / 59.44% [53.69, 68.26] | 9.602 s [9.094, 10.328] / 42.45% [40.37, 45.06] | −5.946 s / −17.505 pp [−23.20, −12.30]；4/4 R< |
| Host CPU 秒差 / % 单核 | 2.070 s [1.688, 2.172] / 7.755% [6.54, 8.42] | 1.398 s [1.391, 1.500] / 6.155% [6.08, 6.71] | −0.672 s / −1.60 pp [−2.34, +0.17]；混合（1 对 +0.17） |
| 整树 CPU 秒差 / % 单核 | 17.570 s [15.531, 20.609] / 67.515% [60.23, 76.04] | 11.047 s [10.484, 11.734] / 48.835% [46.55, 51.20] | −6.656 s / −19.455 pp [−24.84, −12.13]；4/4 R< |
| 前端 GPU Dedicated（精确 PID 和） | 174,020,608 B [173,502,464, 192,491,520] | 66,846,720 B [66,813,952, 66,945,024] | −107,173,888 B [−125,546,496, −106,688,512]；4/4 R< |
| 前端 GPU Shared（精确 PID 和） | 20,557,824 B [20,557,824, 20,758,528] | 45,871,104 B [45,314,048, 47,542,272] | +25,313,280 B [+24,756,224, +26,783,744]；4/4 R> |
| 帧间隔中位 | 116.629 ms [100.076, 116.640] | 49.992 ms [49.989, 49.996] | −66.637 ms [−66.651, −50.080]；4/4 R< |
| 帧间隔 p95 | 150.065 ms [150.046, 150.189] | 66.634 ms [50.091, 66.691] | −83.484 ms [−99.972, −83.377]；4/4 R< |
| 帧间隔 p99 | 224.974 ms [166.721, 350.000] | 75.021 ms [66.695, 83.359] | −158.272 ms [−266.641, −83.386]；4/4 R< |
| 帧间隔 max（保留） | 524.999 ms [516.642, 533.327] | 766.637 ms [466.667, 1016.619] | +241.653 ms [−66.611, +499.900]；混合 |
| 帧间隔 >50ms / >100ms 次数 | 167.5 [165, 171] / 116.5 [112, 123] | 120.5 [111, 183] / 1.5 [1, 3] | −46.5 [−55, +12] 混合 / −115.5 [−121, −109] 4/4 R< |
| 呈现帧数（窗口内） | 211 [211, 212] | 427 [421, 432] | +216 [209, 221]；4/4 R> |
| Rune 帧 CPU 工作 update+encode 中位 / p95 | —（未测） | 19.308 [18.920, 20.051] / 28.676 [26.007, 32.277] ms | — |
| Rune 提交间隔中位（辅助，非呈现） | — | 46.882 [46.639, 46.966] ms | — |

各轮原始值见 `summary.md` §3 与 `summary.json`。异常值（如 Rune max 466.667–1016.619 ms、Electron 第 1 轮中位 100.076 ms
vs 其余 116.6 ms、Host Private p3-1 116.6 MB vs 其余 ≥148 MB）**均保留**；配对差方向混合的指标如实标混合，不与一致性
信号混排。**本报告不计算/不给出节省比例。**

### 4.4 真实窗口帧间隔：方法与结果

- **Electron（0.4.0 安装版壳，真实窗口）**：通过 CDP `Tracing` 采集真实窗口 Chromium viz 的 `Display::FrameDisplayed`
  事件时间戳（呈现完成；非离屏 headless、非虚拟时钟）；与 `DrawFrame`、`DCompPresenter::Present`、`Display::DrawAndSwap`
  计数交叉核对，四者原始计数一致（217/214/212/213；同 `ts_us` 重复事件各轮去重 5/3/1/2 条后为 212/211/211/211）。
  `electron-frames.csv` 保存逐帧 `ts_us/ts_ms/interval_ms`，`trace-summary.json` 保存事件计数、窗口起止与去重数。
  完整 trace 未入仓（探针约 21 MB/6 s）；可按 `METHOD.md` 命令复采。
- **Rune（冻结 release，真实窗口）**：应用 `App::on_frame_presented` 的 Windows DXGI `presented_at`（真实扫描输出时间）
  写入 `rune-frames.csv`；按 `Drawn` 且 epoch 落入 [streamStart, measureEnd] 的帧取对应 `pres`；4 轮 presented 时间戳覆盖
  421/432/427/427 帧、缺失 0 帧；另报提交间隔 `encodedIntervalMs` 与帧 CPU 工作 `update_ms+encode_ms`（中位 19.3 ms /
  p95 28.7 ms，解释 50 ms≈3×16.67 ms 呈现间隔与少量 33 ms 间隔）。
- **结果**：Rune 真实呈现间隔中位 49.992 ms、p95 66.634 ms、p99 75.021 ms，但 max 异常值 466.667–1016.619 ms（>50ms 111–183 次、
  >100ms 1–3 次）；Electron 中位 116.629 ms、p95 150.065 ms、p99 224.974 ms、max 516.642–533.327 ms（>100ms 112–123 次）。
  Electron 的 p50/p95 与客户端 `DATA_NOTIFY_INTERVAL_MS=100` 的日志发布节流（约 10 fps 上限）及重绘开销一致，**不能**把这一
  差异直接当作渲染后端等价成本；Rune 按 Host 事件驱动重绘。两侧帧间隔都受 60 Hz vsync（16.666 ms）量化；本数据只说明
  该负载/窗口下的真实呈现节奏，不外推为“显示更流畅”或“节省比例”。
- **缺口**：Electron 未保存完整原始 trace（只留提取 CSV + 事件计数 + 哈希/字节未落盘，可复跑）；Rune/Electron 插桩方式
  不同（应用回调 vs Chromium tracing），开销不等同；启动阶段未做配对复测（只修工具/文档）。

### 4.5 负载/口径不等价与缺口（必须与数字一起读）

1. **进程范围不同**：Electron 前端 = 5 进程树（browser/renderer/GPU/utility...，每轮 PIDs 见 `samples.csv` 末两列）；
   Rune 前端 = 1 进程；Host = 独立 fixture Host 进程（1 个 `electron.exe` run-as-node，非安装版自身 Host）；整树 = 前端∪Host。
2. **实现架构/节流不同**：Electron 客户端日志发布节流 100 ms；Rune 按 Host 事件重绘；GPU 路径（Chromium ANGLE/D3D11 vs
   wgpu DX12）不同；两组数据不是同进程模型。
3. **GPU 口径**：`GPUProcessMemory` 精确 PID 计数器（同 PID 多适配器求和），不是全 GPU 显存/利用率；Electron 求和 5 PID，
   Rune 单 PID；Dedicated 与 Shared 两个方向相反，不能合成单一“GPU 占用”或节省比例。
4. **帧间隔仪器不同**：Rune = 应用内 DXGI `presented_at`；Electron = CDP Tracing `Display::FrameDisplayed`；均为真实窗口
   呈现完成时间、非离屏；但采集机制/开销不同；Electron 完整 trace 未入仓。
5. **Host 侧**：同一冻结提交导出的 0.4.0 组合根 + 模拟器件 `Device`（`BENCH-SIMULATED`）；不是物理串口。Host 轮间
   Private 有波动且配对差方向混合，未据此下结论；`deliveredBytes` 响应和滞后于生成字节（两值均留档）。
6. **系统环境**：单机 Windows 10 19044 / AMD R5 430 / 1920×1080 / 1280×820 DPR1 / 20 s；未测 soak、4K/高 DPI、多显示器、
   真实设备、网络/签名打包；未测 Electron 仓库 dev 壳。
7. **未估算节省比例、未推断 60 Hz 流畅**；所有统计保留离群值。

---

## 5. 验证与测试复跑

| 命令 | 结果 | 证据 |
|---|---|---|
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype`（app/） | **29 passed / 0 failed** | `tests/cargo-all.txt` |
| `cargo test ... readonly` | **4 passed / 0 failed** | `tests/cargo-readonly.txt` |
| `cargo test ... overflow_keeps_stable_line_keys` | **1 passed / 0 failed** | `tests/cargo-overflow.txt` |
| `node --test test\host-instance.test.mjs test\host-isolation.test.mjs`（Windows Node） | **10 passed / 0 failed** | `tests/node-host-instance-isolation.txt` |
| `node --test test\encoding.test.mjs` | **6 passed / 0 failed** | `tests/node-encoding.txt` |
| `node --test test\host-entry.test.mjs test\architecture.test.mjs test\architecture-guard-mutations.test.mjs` | **65 passed / 0 failed** | `tests/node-host-entry-architecture-mutations.txt` |
| `node --test --test-isolation=none "test/*.test.mjs"`（全量，Windows Node） | **1882 tests / 1874 pass / 4 fail / 4 skipped**（288.6 s）；4 红与基线一致（`host-composition`、`intermittent-tools`、`skylight-migration`、`storage-root-migration`），无新增红 | `tests/npm-test.txt` |
| `python3 scripts/test-img-diff.py -v` | **13 passed / OK**（核对 R2 热图/掩膜修正） | `tools/python-img-diff.txt` |
| `perf-p4.ps1 -Mode startup`（修正版启动工具，release exe） | exit 0：`PROCESS_CREATED_EPOCH_MS` → `WINDOW_MAPPED_MS 793`（`WINDOW_RECT 182,182,1296,828`）→ `FIRST_ENCODED_MS 407` → `FIRST_PRESENTED_MS 911`（`PIXEL_VISIBILITY CONFIRMED_BY_FIRST_PRESENT_TIMESTAMP`）；`FIRST_SCREEN_MS_ON_READY 220` 分列 | `tools/perf-p4-startup.txt` |

（npm 全量结果：1882 tests / 1874 pass / 4 fail / 4 skipped，与任务给定基线一致；4 红为 `host-composition`、
`intermittent-tools`、`skylight-migration`、`storage-root-migration`，均属本批之前既有，无新增红。本批不改生产 Host/客户端逻辑；
仅 `app/src/main.rs` 加 env-gated 观测、脚本/配置/文档更正。）

---

## 6. 未做 / 缺口 / 保留边界

- 未做 Standards 2（`main.rs`/`host_source.rs` 拆分与状态投影）——按任务留后续批；本批未改 UI/交互/视觉/协议逻辑
  （除 env-gated R3 帧日志）。
- 未重跑启动配对统计；仅修正工具与历史文档，并给出工具验证输出。
- 未做 soak、4K/高 DPI、多显示器、真实串口/设备、真实用户 IME/无障碍；未测 Electron dev 壳；未保存 Electron 完整原始 trace。
- 未合并 `main`、未替换安装版、未重启/升级生产 Host；全部实跑隔离，真实用户目录指纹前后不变；未接真实设备/私钥/生产数据。
- 历史 p4 原始数据保留原样；`p4/SHA256SUMS.txt` 因改说明更新 2 行后 32/32 OK；`p5` 等历史证据未改（p5 REPORT 仍记录其自身轮次）。
- `evidence/r3` 中 `rounds/run-order.json` 环境字段由 PowerShell UTF8 查询后已核对（原一次 CP936 乱码已在生成前修正写入）。

## 7. 证据索引（`deliverables/rune-prototype/evidence/r3/`）

```
REPORT.md                       本报告
METHOD.md                       方法/复跑命令/缺口
summary.json / summary.md       8 轮汇总（中位数/配对差/独立 CSV 复算/口径说明）
build/
  build-release.txt             冻结提交、构建命令/耗时、exe 大小/SHA256、快照归属
  host-snapshot-version-marker.json  冻结提交导出的 Host 快照版本标记
load/
  runtime-perf.longline.config.json  持久化长行配置副本
  config.sha256.txt             配置哈希与行定义
  samples.json                  首/中/尾行样本（1000 字符+CRLF=1002 B）与 SHA256
  throughput.json               各轮累计字节/实际吞吐/时间窗/样本/批哈希
rounds/
  run-order.json                4 对 AB/BA 计划/顺序、环境、配置/exe/脚本/快照哈希、噪声前后
  p1-1-electron/ p1-2-rune/ p2-1-rune/ p2-2-electron/
  p3-1-electron/ p3-2-rune/ p4-1-rune/ p4-2-electron/
    每个目录：samples.csv（原始进程树/GPU/CPU 端点）、load.json、load-batches.ndjson、
    round.json、window.json、rune-frames.csv 或 electron-frames.csv + trace-summary.json、app/host 日志
tests/                          cargo / node / npm 全量复跑输出
tools/                          python img-diff 单测、perf-p4 startup 工具验证输出
SHA256SUMS.txt                  r3 证据逐文件清单（本文件自身不列入；生成后复算）
```

复跑/独立复算示例（Windows Node）：

```powershell
# 汇总（从各轮 samples.csv 独立复算 CPU/内存并与 round.json 核对）
node deliverables\rune-prototype\scripts\r3\summarize.mjs ^
  --rounds deliverables\rune-prototype\evidence\r3\rounds ^
  --summary-dir deliverables\rune-prototype\evidence\r3
# 证据哈希校验（WSL/Git Bash）
cd deliverables/rune-prototype/evidence/r3 && sha256sum -c SHA256SUMS.txt
```
