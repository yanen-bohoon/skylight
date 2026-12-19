# 明窗（Skylight 0.4.0）× Rune 原型 · 最终交付清单

> 日期：2026-12-19　分支：`rune-recon`　状态：五批交付完成，第四批独立红线评审 🟢（非阻塞项已在第五批收口）

## ① 工作区 / 基准 / 最终 HEAD / 文件清单

| 项 | 值 |
|---|---|
| 工作区 | `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon`（WSL：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`） |
| 分支 | `rune-recon` |
| 基准 `main` | `73120cf4386108dd919562fcb21afcdbd33b5a5f`（2026-12-18，`docs(release): Skylight 0.4.0 稳定版打包安装记录与证据`） |
| 第四批交付（本批父提交） | `ed211b178154d57313b9d237de81a35bd8ada0f3` |
| 最终 HEAD | 本文件所在提交（自引用无法内嵌自身哈希）；用 `git log -1 --format=%H -- deliverables/rune-prototype/FINAL-DELIVERY.md` 或 `git rev-parse HEAD` 读取 |
| git range | `main..HEAD`（`73120cf..HEAD`，共 8 个提交：前四批 7 个 + 第五批 1 个）；实测清单用 `git log --oneline 73120cf..HEAD` 与 `git diff --stat 73120cf..HEAD` |
| 工作区状态 | 干净（`git status --short` 空；`REVIEW-第四单元.md` 已随第五批入档） |

提交序列（`git log --oneline 73120cf..HEAD`）：

```
<第五批 HEAD> 第五批：评审收口（隔离护栏 + 只读守卫 + 解析收紧 + 最终交付清单）
ed211b1      第四批：Host 只读隔离接入 + 2000 行修复 + 性能采样
35a3b36      docs(rune-prototype): 第三单元报告（代表性界面与交互/主题/DPI）
607dba0      feat(rune-prototype): 第三批代表性界面与主题/DPI/IME/标题栏能力
52fe27a      docs(rune-prototype): 第二单元报告（第一批两态）
d31cdb8      feat(rune-prototype): 第一批两态 1:1 原型（主窗空闲 + 活跃日志）
65c114f      docs(rune-prototype): 第一单元联合评审报告
2bbc83a      docs(rune-prototype): Rune 构建冒烟、明窗 UI 盘点与原型实施计划
```

文件清单 / 分类（`git diff --name-only 73120cf..HEAD` 的完整清单以 git 为准）：

| 分类 | 路径 | 说明 |
|---|---|---|
| 仓库级代码/测试 | `app/main.mjs`、`.gitattributes`、`test/encoding.test.mjs`、`test/host-instance.test.mjs`、`test/host-isolation.test.mjs`、`scripts/runtime-perf/fixture.mjs` | 仅 Host 隔离相关最小改动与编码守卫；未改 `client-src/`、`shell/` 生产 UI |
| 原型应用 | `deliverables/rune-prototype/app/{Cargo.toml,README.md,src/{main.rs,tokens.rs,icons.rs,host_source.rs}}` | 独立 Rune crate（`rune-skylight-prototype`），Rune 走 `D:/rune-vendor` path 依赖 |
| 原型脚本 | `deliverables/rune-prototype/scripts/*` | `host-isolated.ps1`、`host-fixture-load.mjs`、`perf-p4.ps1`、`capture-*.mjs/ps1`、`run-*.ps1`、`img-diff.py`、`img-side-by-side.py`、`interaction-*.json` |
| 文档/报告 | `deliverables/rune-prototype/{README.md,01-Rune调研与构建手册.md,02-明窗UI盘点与设计令牌.md,03-原型实施计划.md,REPORT-第一..五单元.md,REVIEW-第四单元.md,FINAL-DELIVERY.md}` | 计划/实施/评审/交付 |
| 证据 | `deliverables/rune-prototype/evidence/{hello-window,cjk-smoke,build,gate-refs,p1p2,p3,p4,p5}/` | 冒烟、三批闸门、第四批溢出/Host/性能、第五批收口；主要目录含 `REPORT.md` 与 `SHA256SUMS.txt` |
| 截图基准 | `deliverables/rune-prototype/screenshots/` | `S01`–`S12`（安装版 0.4.0 实拍/对照）、`R01`–`R08`（形态参考，非 0.4.0 壳）、`README.md` |
| 冒烟夹具 | `deliverables/rune-prototype/cjk-smoke/` | 第一单元中文冒烟 crate |
| 外部依赖 | `D:\rune-vendor`（不在仓库、不提交） | Rune `dev` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48` |

统计（含本文件）：`git diff --stat 73120cf..HEAD` → **240 files changed, 84,703 insertions(+), 11 deletions(-)**；其中第五批 `ed211b1..HEAD` → **26 files changed, 5,817 insertions(+), 42 deletions(-)**。大部分改动是 `deliverables/rune-prototype/evidence/` 与 `screenshots/` 的二进制证据图。

## ② Windows 运行与复跑步骤

**环境/依赖**：Windows 11；PowerShell 5.1；Node v24.15.0（`C:\Program Files\nodejs\node.exe`）；
Rust / Cargo 1.100.1（MSVC 工具链）；Rune 固定源码 `D:\rune-vendor` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`
（`app/Cargo.toml` 写 `path = "D:/rune-vendor/crates/rune"`，启用 `tooling`）；GPU AMD Radeon R5 430 / wgpu Dx12；
仓库 `node_modules/` 已在位（gitignored，全量 `npm test` 需要）。**所有 cargo 命令显式带
`--target-dir "D:\rune-target"`**（C 盘仅约 5 GB，不能用默认 target）。原型运行不需要 npm/网络/端口。

### 构建原型

```powershell
Set-Location C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\app
cargo build --target-dir "D:\rune-target"                 # debug：D:\rune-target\debug\rune-skylight-prototype.exe（95,629,312 B）
cargo build --target-dir "D:\rune-target" --release       # release：D:\rune-target\release\rune-skylight-prototype.exe（49,735,680 B，含 Rune tooling）
```

（`.cargo/config.toml` 已配 rust-lld；release 首次全量 395.5 s、增量 20.8 s 见 `evidence/p4/perf/release-build.txt`。）

### 隔离 Host（不碰生产实例；只用独立 `SKYLIGHT_HOME` + 唯一 `--instance`）

```powershell
Set-Location C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype
powershell -File scripts\host-isolated.ps1 start  -HostHome D:\rune-p5-host\home -Instance p5
powershell -File scripts\host-isolated.ps1 status -HostHome D:\rune-p5-host\home -Instance p5
#   → RUNNING pid=<pid> url=http://127.0.0.1:<port> state=running version=0.4.0
powershell -File scripts\host-isolated.ps1 stop   -HostHome D:\rune-p5-host\home -Instance p5 -Clean
```

- 护栏：只带 `--instance` 而未设 `SKYLIGHT_HOME`（存储根仍是平台默认）时入口直接拒绝（exit 1，
  提示设 `SKYLIGHT_HOME`），不会共享/删除生产 `host.lock.json`；隔离实例跳过存储根/launcher 偏好迁移。
- `stop` 仅在命令行为「本仓库 `app\main.mjs` + `--instance=<本次实例>`」时发 shutdown/强杀；`-Clean`
  仅在本脚本写的 `.host-isolated.json` 标记存在且实例/目录匹配时删除目录。
- 测试期间未触碰/未重启任何生产 Host；真实用户目录前后逐字节不变（`evidence/p5/isolation/user-dirs-*.txt`）。

### 原型启动（场景参数）

```powershell
# 默认（无 --scene）：log-active + 持续追加（交互）；默认数据源 = 确定性夹具 BENCH-SIMULATED
& D:\rune-target\debug\rune-skylight-prototype.exe
# 场景：idle | log-active | log-scrolled | settings | settings-light | new-session |
#       device-drawer | flashing | log-2000 | log-overflow | log-light
& D:\rune-target\debug\rune-skylight-prototype.exe --scene idle
& D:\rune-target\release\rune-skylight-prototype.exe --scene settings
# 无头截图（PNG）：
& D:\rune-target\debug\rune-skylight-prototype.exe --snap out.png --scene log-active --size 1280x820 --scale 1
# 只读接入真实隔离 Host（R1 起：必须同时设 SKYLIGHT_HOME + SKYLIGHT_INSTANCE；
# 隔离 home 必须带 host-isolated.ps1 start 写出的 .host-isolated.json，只接受该标记 pid 对应的
# skylight/host-<pid>-<token8>.json 与回环 URL，不再按最新修改时间猜 discovery）：
$env:SKYLIGHT_SOURCE   = 'host'
$env:SKYLIGHT_HOME     = 'D:\rune-p5-host\home'
$env:SKYLIGHT_INSTANCE = 'p5'
& D:\rune-target\debug\rune-skylight-prototype.exe --scene idle
Remove-Item Env:SKYLIGHT_SOURCE, Env:SKYLIGHT_HOME, Env:SKYLIGHT_INSTANCE
```

### 性能采样（release；第四批口径，第五批未重采）

```powershell
# idle：真实隔离 Host（空会话）
powershell -File scripts\perf-p4.ps1 -Mode idle -HostHome D:\skylight-p4-host\home -Seconds 10
# stream：fixture Host 以 900 行/s 喂（需先启动 scripts\host-fixture-load.mjs），等价夹具
#   RETEST_INSTANCE 给 fixture Host 透传 --instance；SKYLIGHT_PERF_FEED 是原型内部追加载荷
powershell -File scripts\perf-p4.ps1 -Mode stream -HostHome D:\skylight-retest-round-p4 -Seconds 20
# scroll：release headless --scene log-2000 --size 1280x820 --scale 1 + --frames/--trace
powershell -File scripts\perf-p4.ps1 -Mode scroll -Seconds 10
# startup：窗口可见 + on_ready 的 FIRST_SCREEN_MS
powershell -File scripts\perf-p4.ps1 -Mode startup -HostHome D:\skylight-p4-host\home
```

### 测试 / 回归命令（Windows Node 24 + cargo，本批已复跑）

```powershell
Set-Location C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon
node --test test\host-instance.test.mjs test\host-isolation.test.mjs    # 9 pass / 0 fail
node --test test\host-lock.test.mjs test\host-rpc.test.mjs              # 50 pass / 0 fail（~73 s）
node --test test\encoding.test.mjs                                      # 6 pass / 0 fail
node --test test\host-entry.test.mjs test\architecture.test.mjs test\architecture-guard-mutations.test.mjs   # 65 pass
Set-Location deliverables\rune-prototype\app
cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype readonly    # 4 pass（只读守卫）
cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys  # 1 pass
Set-Location ..\..\..
npm test     # = node --test --test-isolation=none "test/*.test.mjs"
```

`npm test` 结果：**1881 tests / 1872 pass / 5 fail / 4 skipped**（第五批两次全量一致；证据
`evidence/p5/tests/npm-test.txt`、`npm-test-rerun.txt`）。其中 4 项为第四批已确认的既有红
（`host-composition`、`intermittent-tools`、`skylight-migration`、`storage-root-migration`）；第 5 项两次
各不相同（`userdata-migration-electron.test.mjs:154` / `host-migration.test.mjs:187`），单独运行均全绿
（3/3、6/6，`evidence/p5/tests/flaky-standalone.txt`），且相关模块本批未改，属 `--test-isolation=none`
全量串行下的既有偶发，无本批新增红。只读守卫变异自证见 `evidence/p5/readonly/guard-mutation-red.txt`
（加 `serial.write` → 2 failed，已还原）。

## ③ 原型入口 / 截图索引 / 性能表

### 入口

| 项 | 值 |
|---|---|
| debug exe | `D:\rune-target\debug\rune-skylight-prototype.exe`（95,629,312 B） |
| release exe | `D:\rune-target\release\rune-skylight-prototype.exe`（49,735,680 B，含 tooling 供 `--frames/--trace`） |
| 场景 | `idle`、`log-active`、`log-scrolled`、`settings`、`settings-light`、`new-session`、`device-drawer`、`flashing`、`log-2000`、`log-overflow`、`log-light`；缺省 `log-active` 实时追加 |
| 截图参数 | `--snap <png> --scene <name> --size 1280x820 --scale <1|1.5|2>`；窗口实拍用 `scripts/run-rune-smoke.ps1` / `capture-*.ps1` |
| 数据源 | 默认确定性夹具（界面保留 `BENCH-SIMULATED` 语义）；`SKYLIGHT_SOURCE=host` 只读接 Host（`host.status`/`sessions.list`/`/events`/`/serialLog/stream`） |

### 截图 / 对照索引

| 路径 | 内容 |
|---|---|
| `screenshots/S01-main-dark-empty-0.4.0.png` | 安装版 0.4.0：主窗空闲（深） |
| `screenshots/S04-log-active-dark-0.4.0.png` / `S05-log-scrolled-dark-0.4.0.png` | 安装版 0.4.0：活跃日志顶部/底部（深） |
| `screenshots/S07`–`S12` | 安装版 0.4.0：设置深/浅、新建会话、设备抽屉、烧录中、浅色日志（S02/S04-light/S05-light/S06 为旧/对照） |
| `screenshots/R01`–`R08` | 形态参考（DSH 面板/旧参考，**非** 0.4.0 壳）；说明见 `screenshots/README.md` |
| `evidence/p1p2/` | 第一批两态：`proto-*.png`、**并排** `side-*.png`、**差异热图** `diff-*.png`、度量 `metrics-*.txt`、窗口实拍/交互 `live-*.png`/`hover.png`/`scrolled.png` |
| `evidence/p3/` | 第三批：`proto-*.png`/`side-*.png`/`diff-*.png`/`metrics-*.txt`（设置深/浅、新建、设备抽屉、烧录、浅色日志）、`dpi/`（1.5×/2× 原型与安装版）、`ime-*.png`、`copy-window.png`、`scrollbar-drag.png`、`titlebar-*.png/.txt`、`virtualization.txt`、`log-2000.*`、`perf/` |
| `evidence/p4/` | 第四批：`host/`（产品隔离 Host 空态 `product-host-empty.png`、脱敏 discovery、fixture 流实拍 `fixture-host-live-1/2.png`、`fixture-load.log`、回归文本）、`overflow/`（`log-overflow.json/.png`、复现/根因）、`perf/`（idle/stream/scroll/startup 原始 CSV/trace/summary） |
| `evidence/p5/` | 第五批收口：`isolation/`（e2e 启停、所有权拒绝、用户目录前后）、`readonly/`（只读守卫绿 + 变异红）、`tests/`（node 测试、npm 全量两次、偶发单独复跑）、`REPORT.md` |

闸门汇总（img-diff，threshold 8 / 32；p3 起掩膜 `1142,0,138,40` 排除 Rune 自绘三键）：

| 界面 | 参考 | 差异 t8 / t32 |
|---|---|---|
| 空闲主窗 | S01 | 2.41% / 0.96%（p1p2） |
| 活跃日志顶部/底部 | S04 / S05 | 9.41% / 3.93%、8.95% / 3.78%（p1p2）；掩膜口径 9.46% / 3.95%、8.99% / 3.80%（p3） |
| 窗口实拍（顶部） | S04 | 7.70% / 2.37%（p1p2） |
| 设置（深）/（浅，空背景） | S07 / S11 | 6.87% / 2.31%、11.18% / 2.99% |
| 新建会话内联 | S08 | 5.38% / 1.55% |
| 设备抽屉 | S09 | 3.06% / 1.46% |
| 烧录中 | S10 | 11.55% / 3.78% |
| 浅色活跃日志 | S12 | 8.54% / 5.34% |

差异集中在字形栅格（ClearType vs 灰度 AA）；布局/颜色/控件位置对齐，详见各 `REPORT.md`。

### Release 性能表（第四批历史单次参考；R3 口径更正）

| 指标 | idle（真实隔离 Host，空会话） | stream（fixture Host，**短行 80 B/行、名义 72,000 B/s**） |
|---|---|---|
| Rune 前端单进程 PrivateMemorySize64（**不含 Host/整树**） | **156,704,768 B ≈ 149.4 MiB** | **201,285,632 B ≈ 192.0 MiB** |
| Rune 前端单进程 WorkingSet64 | 166,830,080 B ≈ 159.1 MiB | 212,869,120 B ≈ 203.0 MiB |
| 该 PID GPU Dedicated / Shared（非全 GPU） | 62,476,288 / 43,606,016 B ≈ 59.6 / 41.6 MiB | 66,879,488 / 46,428,160 B ≈ 63.8 / 44.3 MiB |
| CPU（该进程平均） | **0.0 s / 10 s → 0%**（低于分辨率） | **4.203 s / 20.612 s = 20.4% 单核**（历史 end 端点未入 CSV） |
| 启动句柄出现（中位，3 次；非像素可见） | **135 ms**（135/135/136；Start-Process 返回→MainWindowHandle 非零） | 136 ms（单次） |
| FIRST_SCREEN_MS（中位；on_ready 自报，非像素上屏） | **179 ms**（155/179/182） | 224 ms（单次） |
| 离屏 headless 滚动 frame cpu（600 帧；**非显示帧间隔**） | — | **mean 2.059（剔首帧）/ p50 1.421 / p95 6.890 / p99 10.073 ms**；除首帧外 1/599 帧 >16.67 ms；346 at-rest 帧被强制绘制 |

口径（R3 更正）：第四批 stream 实际是 **短行 80 B/行（含 CRLF；去 CRLF 78 字符），900 行/s 名义 72,000 B/s**，
**不是「约 1000 字符/行」**；原脚本把配置临时复制进 HOME 且无配置哈希/行样本，不能证明曾调成长行。
`149.4 / 192.0 MiB` 只是 Rune **前端单进程** Private（不含隔离 Host/fixture、不含整树）；CPU = 该进程累计
CPU 秒差 / 墙钟（100% = 单核）；GPU 是该 PID 的 `GPUProcessMemory` 计数器，不是全 GPU 显存/利用率；
`6.89 ms` 是**离屏 headless 的 CPU 帧耗时**（虚拟时钟、at-rest 帧被强制绘制；236.6 fps 不是显示帧率），
不是显示帧间隔/掉帧率，**不能推导「接近 60 Hz 预算的显示流畅」，也不能估算节省比例**；启动数值不证明像素可见；
历史 CPU end 端点未写入 CSV，不能仅凭 CSV 复原 4.203 s；p4 隔离在 p5 护栏之前，不能用 p5 源码追溯证明 p4 不外写。
stream 设备侧是模拟夹具、Host 协议真实；滚动为离屏 headless `log-2000` + 80 次滚轮、600 帧
（`evidence/p4/perf/`、`perf/README.md`）。冻结后同负载交替复测见 `evidence/r3/`；对比与缺口以 r3 报告为准。

## ④ 未验项清单 + Host 接口缺口

**未验/未做（以实际为限）**：

- **Host/原型能力**：仅只读固定订阅第一个串口会话；无 `serial.open/write/close`、无写动作/发送、无
  `sessions.close/activate`、无 `host.shutdown` 原型入口；无 SSH 终端流、无真实设备/烧录、无多会话切换
  （树行切换仅视觉）；断线 1 s 重连不做 `since` 回放、snapshot 重新基线；不解析富事件（时间戳/HEX/过滤）。
- **界面**：过滤浮层、归档/历史/全量日志查看器、退出主机、黑名单规则表、SSH 终端页未做；浅色仅主窗/设置/
  日志（其余浮层未做）；IME **候选窗**定位/真机 IME 未验（headless 组合/提交已验）；系统三键最小化/还原、
  拖拽/Aero Snap 自动化未验（最大化/关闭有实测）；无障碍（Narrator/UIA）、托盘/菜单未验；
  `rune bundle` 打包/签名未做。
- **性能**：第四批历史单次参考仅短行 80 B/行 + 前端单进程口径（见上）；冻结后同负载交替复测见 `evidence/r3/`；长时 soak、4K/高 DPI 性能未测；GPU 计数器为进程维度。
- **测试**：`npm test` 4 项既有红与本批全量串行下的 1 项偶发红（见 ②）；Windows 之外的平台未跑全量。
- **隔离脚本**：同一 `SKYLIGHT_HOME` 下多个不同 `--instance` 仍共享锁/发现目录（契约要求每实例独立根）；
  单独 `--instance` 在默认根已拒绝启动。

**Host 接口缺口（原型只读所依赖面）**：

- 现有 Host 只有发现文件 + `/health` + `/rpc`（token）+ `/events` + `/serialLog/stream`；原型只发
  `host.status`、`sessions.list`（白名单冻结）；写动作、SSH 流、多会话订阅/切换、`since` 回放、
  设备/烧录事件在原型侧与 Host 现有契约中都未开放。
- `--instance` 仅作管道后缀（第四批新增），存储隔离依赖 `SKYLIGHT_HOME`；第五批加了单独使用拒绝护栏，
  但实例化存储命名空间仍是启动器/脚本约定，不是 Host 内置隔离。

## ⑤ 边界声明与证据索引

**边界**：不合入 `main`、不替换安装版 Skylight 0.4.0、不接真实设备/私钥/生产数据；未重启/升级/触碰
现有生产 Host（所有实跑使用隔离 `SKYLIGHT_HOME` + 唯一 `--instance`）；未改
`client-src/`/`shell/` 生产 UI；原型是独立 crate。

**真实与模拟的区分**：

| 面 | 性质 |
|---|---|
| 原型默认界面数据 | 确定性夹具（`BENCH-SIMULATED`），非真实设备 |
| `SKYLIGHT_SOURCE=host` | 真实 0.4.0 源码隔离 Host + 真实 HTTP/WS 协议；仅只读动作；产品空 Host 与 fixture Host 均实测 |
| fixture Host（900 行/s） | 真实 Host 组合根 + 模拟串口传输/设备（`BENCH-SIMULATED`）；用于性能与日志流 |
| 性能 stream | 设备侧模拟、Host 协议真实；数值口径见 ③ |
| 安装版 0.4.0 截图（S01–S12） | 真实安装版 + 隔离 user-data-dir/fixture Host 实拍；`R01–R08` 是形态参考不是 0.4.0 壳 |
| 闸门对比图 | 原型 headless 输出 vs 安装版参考；差异热图如实反映字形栅格差异，不贴整图 |

**证据索引**：

| 路径 | 内容 |
|---|---|
| `REPORT-第一单元.md`、`REPORT-第二单元.md`、`REPORT-第三单元.md`、`REPORT-第四单元.md`、`REPORT-第五单元.md` | 各批实施/数据/未验项 |
| `REVIEW-第四单元.md` | 第四批独立红线评审（🟢 通过 + 6 项非阻塞问题/建议，已在第五批逐项收口） |
| `evidence/p1p2/REPORT.md`、`SHA256SUMS.txt` | 第一批两态闸门、差异与交互证据；`sha256sum -c` 25/26 OK（唯一失败项是第一批遗留的自引用行 `SHA256SUMS.txt` 自身，其余 25 项 OK） |
| `evidence/p3/REPORT.md`、`SHA256SUMS.txt` | 第三批代表性界面、主题/DPI/IME/标题栏、release 构建；**66/66 OK**（`sha256sum -c`） |
| `evidence/p4/REPORT.md`、`evidence/p4/SHA256SUMS.txt`、`evidence/p4/perf/README.md` | 第四批溢出复现/修复、Host 只读接入、性能原始数据；**32/32 OK**（`sha256sum -c`；第五批改 `REPORT.md` 后已同步更新该清单） |
| `evidence/p5/REPORT.md`、`evidence/p5/SHA256SUMS.txt` | 第五批收口证据索引与校验清单；**12/12 OK**（`sha256sum -c`） |
| `evidence/r2/REPORT.md` | **第六批/R2 整改**：S2 视觉重对照/分类度量/真实差异修复 + S3 真实交互 + 最小终端回放；度量、脚本回放、测试与未过阈值如实拆解 |
| `evidence/r3/REPORT.md`、`METHOD.md`、`summary.md`、`rounds/` | **第七批/R3 整改**：S1 声明更正 + 性能工具修正 + 冻结后同负载交替复测（冻结提交 `c0f3457…`，Electron 0.4.0 安装版 vs Rune release 4 对 8 轮；原始 CSV/负载/构建/测试/缺口） |
| `screenshots/README.md` | 截图画廊来源与实拍条件 |
| `03-原型实施计划.md` | 阶段/风险/未覆盖项（已更新至 R3 第七批；临时阈值未改，未过项待 owner 拍板） |

校验命令（WSL / Git Bash）：

```bash
cd /mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon/deliverables/rune-prototype/evidence/p4 && sha256sum -c SHA256SUMS.txt
cd ../p5 && sha256sum -c SHA256SUMS.txt
```
