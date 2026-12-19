# 第四单元报告（溢出稳定性 + Host 只读隔离 + release 性能）

## ① 分支 / HEAD / 基准 / range / 文件清单

| 项 | 值 |
|---|---|
| 分支 | `rune-recon` |
| 交付提交 | 本报告所在提交（HEAD，`git log -1 --format=%H -- deliverables/rune-prototype/REPORT-第四单元.md`）；提交信息「第四批：Host 只读隔离接入 + 2000 行修复 + 性能采样」 |
| 基准（main / merge-base） | `73120cf4386108dd919562fcb21afcdbd33b5a5f` |
| git range | `main..HEAD`；本单元新增 1 个提交（交付内容 + 本报告） |
| 工作区 | 干净（`git status --short` 空） |
| 变更规模 | 交付提交：见 `git show --stat`（源码 + Host 改动 + 测试 + p4 证据 + 文档） |

文件清单：

- 原型：`app/src/host_source.rs`（新）、`app/src/main.rs`（LogLine/seq、Host 只读 UI、log-overflow、启动埋点）、
  `app/src/tokens.rs`、`app/src/icons.rs`、`app/Cargo.toml`（Rune `tooling` feature）、`app/README.md`
- Host：`app/main.mjs`（`--instance`）、`scripts/runtime-perf/fixture.mjs`（`RETEST_INSTANCE`）、
  `test/host-instance.test.mjs`（新）
- 脚本：`scripts/host-isolated.ps1`、`host-fixture-load.mjs`、`perf-p4.ps1`、`interaction-scroll-loop.json`
- 仓库：`.gitattributes`（补齐 `*.rs`/`*.toml`/`Cargo.lock`/`*.jsonl`/`*.py` 文本钉住，编码守卫转绿）、
  `test/encoding.test.mjs`（`git check-attr --stdin`，避开 Windows 命令行长度上限）
- 证据：`evidence/p4/{overflow,host,perf}/`（复现/回归、Host 实拍与测试、性能原始数据）
- 文档：`README.md`、`03-原型实施计划.md`、`REPORT-第四单元.md`

## ② Windows 运行与复跑步骤

环境不变：Windows 11、Rust 1.100.1 MSVC、PowerShell 5.1、Rune `D:\rune-vendor` @ `7fca48d6…`、
`CARGO_TARGET_DIR=D:\rune-target`；原型不需要 npm/网络/端口。

```powershell
# 构建
Set-Location <repo>\deliverables\rune-prototype\app
$env:CARGO_TARGET_DIR='D:\rune-target'
cargo build                  # debug
cargo build --release        # release + Rune tooling（本批 49,735,680 B）

# Host 只读隔离（p4 实例；生产 Host 不参与）
powershell -File ..\scripts\host-isolated.ps1 start
powershell -File ..\scripts\host-isolated.ps1 status
# 原型：$env:SKYLIGHT_SOURCE='host'; $env:SKYLIGHT_HOME='D:\skylight-p4-host\home'
#       & D:\rune-target\debug\rune-skylight-prototype.exe
powershell -File ..\scripts\host-isolated.ps1 stop -Clean

# 性能（release）
powershell -File ..\scripts\perf-p4.ps1 -Mode idle -HostHome D:\skylight-p4-host\home -Seconds 10
# stream 需先启动 scripts\host-fixture-load.mjs（900 行/s），再：
powershell -File ..\scripts\perf-p4.ps1 -Mode stream -HostHome D:\skylight-retest-round-p4 -Seconds 20
powershell -File ..\scripts\perf-p4.ps1 -Mode scroll -Seconds 10
powershell -File ..\scripts\perf-p4.ps1 -Mode startup -HostHome D:\skylight-p4-host\home
```

环境变量/端口：`SKYLIGHT_SOURCE=host`、`SKYLIGHT_HOME`/`SKYLIGHT_DISCOVERY` 指隔离 Host；
Host 只监听 `127.0.0.1` 临时端口（从 discovery 读）；`RETEST_INSTANCE` 只给 fixture Host；
`SKYLIGHT_PERF_FEED` 是原型内部追加载荷。测试时本机没有运行中的生产 Host；隔离 Host 使用
`--instance=p4` + 独立 home，结束后 `host.shutdown` + 删除 home。

回归命令：

```powershell
node --test test\host-instance.test.mjs          # 2 passed
node --test test\host-lock.test.mjs test\host-rpc.test.mjs   # 50 passed
Set-Location deliverables\rune-prototype\app
cargo test --bin rune-skylight-prototype overflow_keeps_stable_line_keys
npm test   # 仓库全量（Windows）：tests 1874 / pass 1866 / fail 4 / skipped 4
```

补充：`npm test` 的 4 项失败均为本批之前 HEAD 既有（见 ④ 与 `evidence/p4/npm-test-summary.txt`）；
本次把 encoding 守卫在 Windows 上的 `ENAMETOOLONG` 修为 `git check-attr --stdin`（该文件 6/6 通过）。
本批相关：host-instance 2/2、host-lock+rpc 50/50、cargo overflow 1/1。

## ③ 变更、默认行为证据与性能

### Host 改动与默认行为

| 文件 | 改动 |
|---|---|
| `app/main.mjs` | `instanceFrom` 解析 `--instance=NAME`/`--instance NAME`（1..64 `[A-Za-z0-9._-]`）；`createMainHost({instance})` 传给 `resolveLockPaths` |
| `scripts/runtime-perf/fixture.mjs` | 夹具透传 `RETEST_INSTANCE`（测试工具，不是产品入口） |
| `test/host-instance.test.mjs` | 解析 + 默认/实例路径测试 |

- 默认 `instance=''` 时管道名/锁文件/发现目录逐字节不变；实例只追加 `.NAME` 管道后缀，存储仍由
  `SKYLIGHT_HOME` 隔离。
- 证据：`host/host-instance-tests.txt`（2/2）、`host/host-default-regression.txt`（50/50）、
  `npm test`（见 ②）。
- 隔离实测（首轮）：启动（pid 55780 / URL 127.0.0.1:63262 / health 200 / version 0.4.0）→ status →
  `host.shutdown` accepted → 进程退出、隔离 home 删除；真实用户数据前后 82 文件 / 15,298,862 B 不变。
- 收尾复验（`host/host-isolated-rerun.txt`）：`--instance=p4` 再启一次（pid 9544 / 127.0.0.1:51236），
  `/health` 与 `host.status`/`sessions.list` 正常、sessions 空；`stop -Clean` 返回 accepted（total 0），
  进程退出、隔离 home 删除；真实用户数据清单前后均为 82 文件 / 15,298,862 B、SHA256 一致。

### 原型只读接入

- discovery → `host.status` + `sessions.list` → `/events` → `/serialLog/stream`；**无 open/write/close**。
- 界面：状态药丸 `HOST 只读`/`HOST 连接中`/`HOST 错误` + help 标注数据源；Host 模式下新会话/发送/重试禁用；
  夹具模式保留 `BENCH-SIMULATED` 并在 help 标明「数据源：夹具」。
- 实测：产品隔离 Host（空）显示 HOST 只读、空树、未发现设备（`host/product-host-empty.png`）；
  fixture Host（会话 + 900 行/s）显示真实树/端点/在线状态，日志从 B1740 推进到 B2063（2,000 行上限，
  `host/fixture-host-live-1/2.png`、`fixture-load.log`）。限制：固定第一串口会话、断线重连 snapshot 重新基线、
  不接 SSH/写动作。

### 2000 行溢出

- 复现：旧实现 key=`log-{下标}` + `Vec::remove(0)`；同一行内容 key 随窗口平移（`overflow/overflow-simulation.txt`）。
- 修复：`LogLine{seq,text}` + 单调 seq，key=`log-{seq}`；单测 `overflow_keeps_stable_line_keys` 通过；
  `log-overflow` 场景 2005 行丢 5 行后挂载 key 为 `log-5..log-46`，首行 B00000005。
- 证据：`overflow/test-overflow.log`、`overflow/test-overflow-rerun.txt`（收尾复跑 1 passed）、`log-overflow.json/.png`。

### release 性能（口径见 `perf/README.md`；R3 已更正负载/范围声明）

> **R3 更正**：第四批 stream 提交脚本是 **短行负载 80 B/行（fillerLength=68、lineBytes=80 含 CRLF；
> 名义 72,000 B/s）**，不是「约 1000 字符/行」；下表数值仅计 Rune **前端单进程** Private/WS/CPU/GPU
> （不含 Host/整树）；GPU 是该 PID 计数器而非全 GPU；滚动 6.89 ms 是离屏 headless 的 CPU 帧耗时
> （虚拟时钟、at-rest 帧强制绘制，236.6 fps 不是显示帧率），不是显示帧间隔/掉帧率，不能推导
> 「接近 60 Hz 预算的显示流畅」或估算节省比例。启动数值是 MainWindowHandle 非零轮询（非像素可见）
> 与应用 `on_ready` 自报；历史 CPU end 端点未写入 CSV，不能仅凭 CSV 复原 4.203 s。

| 指标 | idle（真实隔离 Host 空） | stream（fixture Host，**短行 80 B/行、名义 72,000 B/s**） |
|---|---|---|
| Rune 前端单进程 PrivateMemorySize64 | **149.4 MiB** | **192.0 MiB** |
| Rune 前端单进程 WorkingSet64 | 159.1 MiB | 203.0 MiB |
| 该 PID GPU Dedicated / Shared | 59.6 / 41.6 MiB | 63.8 / 44.3 MiB |
| CPU（该进程平均） | **0%**（10s 内 0.0s，低于分辨率） | **20.4% 单核**（4.203s / 20.612s，历史端点口径） |
| 启动句柄出现（中位 3 次；非像素可见） | **135 ms** | 136 ms（单次） |
| FIRST_SCREEN_MS（中位；on_ready 自报，非像素上屏） | **179 ms** | 224 ms（单次） |
| 离屏 headless 滚动 frame cpu（虚拟时钟，非显示帧间隔） | — | mean 2.059（剔首帧）/ p50 1.421 / p95 6.890 / p99 10.073 ms；除首帧外 1/599 帧 >16.67ms；346 at-rest 帧被强制绘制 |

release：首次全量 395.5 s、最终增量 20.8 s、exe 49,735,680 B。原始数据：`perf/`。
口径注意：单进程原型（无 Electron 分进程），内存不能与 Electron 多进程/整树逐项等号；stream 设备侧是模拟，
Host 协议真实；单次采样（启动 3 次中位）；冻结后的同负载交替复测见 `evidence/r3/`。

## ④ 未验项与 Host 接口缺口

- Host：只读且固定第一个串口会话；无 `since` 回放、无写动作、无 SSH 终端流、无多会话切换；隔离实例要求
  独立 `SKYLIGHT_HOME` + 唯一 `--instance`（生产入口默认行为已保证不变）。
- UI：过滤/归档/历史/查看器/退出/黑名单规则表、SSH 终端、真实设备/烧录未接；浅色其余浮层未做；
  IME 候选窗、三键最小化/还原/拖拽自动化、无障碍、release 打包未验。
- 性能：单次参考；未做冻结后重复/配对、长时间 soak、4K/高 DPI；GPU 计数器是进程维度。
- 测试：Windows 全量 `npm test` 另有 4 项本批之前 HEAD（`35a3b36`）既有红——`host-composition`（项目级 token
  `sessions.list`）、`intermittent-tools`（open 参数断言漂移）、`skylight-migration`/`storage-root-migration`
  （POSIX 权限/路径假设），已在 HEAD 干净 worktree 逐文件复现，与本批无关；本批相关测试均绿
  （host-instance 2/2、host-lock+rpc 50/50、encoding 6/6、cargo overflow 1/1）。详见
  `evidence/p4/npm-test-summary.txt`。
- 溢出：修复的是行身份；环形缓冲窗口位置随丢行平移属产品语义，滚动锚点仍需在真实 2,000 行上限下做 UI 复核。

## ⑤ Rune SHA / GPU / 构建 / target / 文档 / 结论

| 项 | 值 |
|---|---|
| Rune SHA | `7fca48d6336c57deee185f34d11bdedbe36d8d48`（`dev`，`D:\rune-vendor`） |
| GPU | wgpu **Dx12** / DiscreteGpu：AMD Radeon R5 430 |
| 构建 | release 全量 395.5 s、增量 20.8 s、exe 49,735,680 B（含 tooling） |
| target | `D:\rune-target`（release 约 1.0 GB；总 target 22+ GB） |
| 文档 | `01/02/03`、`app/README.md`、`evidence/p4/REPORT.md`、`perf/README.md` |

建议/拍板：

1. Host `--instance` 语义建议保持：只加管道后缀，存储必须配 `SKYLIGHT_HOME`；写动作/多会话流在独立红线评审后
   再开。
2. 只读原型当前只订阅第一串口会话；若下一批要验证多会话，需要给 `host_source` 增加会话切换/重订阅通道。
3. 性能数值为单次参考；第四批冻结后按仓库 perf 规则做重复、配对与异常值处理，并与明窗基线分口径报告。
4. 2000 行溢出的身份问题已修；仍需在真实 Host 持续 900 行/s 下目视确认滚动锚点/选择不跳。
