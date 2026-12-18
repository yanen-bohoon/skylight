# 第四批实施结果：溢出稳定性 + Host 只读隔离接入 + release 性能采样

## 1. 2000 行溢出：复现、根因、修复、回归

- **复现（旧实现 HEAD 607dba0）**：`State.lines: Vec<String>`，虚拟行 key 是下标 `log-{i}`；
  `append_line` 超 `MAX_LINES=2000` 时 `lines.remove(0)`。见 `overflow/overflow-simulation.txt`：
  丢一行后同一行内容 `B00000005` 的 key 从 `log-5` 变 `log-4`，再变 `log-3`。
- **根因**：行身份（key）绑定可变数组下标；环形缓冲窗口平移时，memo/焦点/选择/滚动锚点
  把“新行”误认成“旧行”。
- **修复**：`LogLine { seq, text }` + 单调 `next_seq`；虚拟行 key 用 `log-{seq}`；溢出只丢最旧行，
  存活行 seq 与文本不变。
- **回归**：
  - 单测 `overflow_keeps_stable_line_keys` 通过（`cargo test --bin rune-skylight-prototype`，
    `overflow/test-overflow.log`）。
  - 场景 `log-overflow`（2005 行丢 5 行）元素树挂载 key 为 `log-5..log-46`，首行 B00000005；
    不是重新编号的 `log-0..`（`overflow/log-overflow.json`）。

## 2. Host 只读隔离接入（本批核心）

### 2.1 Host 现有入口与命名规则

- Host 入口：`app/main.mjs`，生产只认 `--shell=never|auto`；第四批新增 `--instance=NAME`
  （只改管道后缀，存储仍由 `SKYLIGHT_HOME` 隔离；第五批补了「单独 `--instance` 拒绝启动」护栏，
  见 `../p5/` 与 `REPORT-第五单元.md`）；管道即锁。
- 管道：`\\.\pipe\skylight.<sha256(os.homedir())[:12]>`；`app/announce.mjs:156-161` 已留
  `instance` 后缀（此前只给测试用）。
- 存储/发现文件：`resolveHostDirectory()` → `<SKYLIGHT_HOME>/skylight`；发现文件
  `host-<pid>-<token8>.json`。
- HTTP：`/health`、`/rpc`（token 头 `x-skylight-token`）、`/events`（WS，`?token=`）、
  `/serialLog/stream?sessionId=&token=`（WS）。

### 2.2 最小改动

| 文件 | 改动 |
|---|---|
| `app/main.mjs` | `instanceFrom(argv)` 解析 `--instance=NAME` / `--instance NAME`（1..64 `[A-Za-z0-9._-]`）；`createMainHost` 新增 `instance=''` 并传给 `resolveLockPaths` |
| `scripts/runtime-perf/fixture.mjs` | 测试夹具透传 `RETEST_INSTANCE`（只读联调/性能夹具，不是产品入口） |
| `test/host-instance.test.mjs` | 解析与默认/实例路径测试 |
| 原型 | `app/src/host_source.rs` 只读客户端 + UI 数据源/状态 |

**默认行为证据**：无 `--instance` 时管道名 = 原字符串（测试逐字节比较）；`host-lock` + `host-rpc`
既有 **50/50** 通过。证据：`host/host-instance-tests.txt`、`host/host-default-regression.txt`。

### 2.3 隔离启动 / 清理（已实测）

```powershell
powershell -File scripts\host-isolated.ps1 start     # --instance=p4 + SKYLIGHT_HOME=D:\skylight-p4-host\home
powershell -File scripts\host-isolated.ps1 status
# 原型只读：SKYLIGHT_SOURCE=host, SKYLIGHT_HOME=<隔离 home>
powershell -File scripts\host-isolated.ps1 stop -Clean
```

实测：启动成功（URL http://127.0.0.1:63262，pid 55780，/health 200，version 0.4.0）；`stop -Clean`
通过 `host.shutdown` 优雅退出（accepted，total 0），隔离 home 与进程清理完成；真实用户数据前后 82 文件 /
15,298,862 字节不变；全程没有生产 Host（测试时本机无运行中 Host），默认管道未被占用。
收尾复验见 `host/host-isolated-rerun.txt`（pid 9544 / 127.0.0.1:51236，同样 accepted total 0；
用户数据清单 SHA256 前后一致）。

### 2.4 原型只读通路与数据源标注

- discovery → `host.status` + `sessions.list` → `/events`（`sessions.reset`/`session.*`/`host.state`）
  → `/serialLog/stream`（`snapshot`/`data`）。**只调用只读动作，没有 open/write/close/activate**。
- 界面：状态药丸 `HOST 只读` / `HOST 连接中` / `HOST 错误`；悬停 help 写明数据源。
  新会话按钮、发送栏、重试键在 Host 模式禁用。
- 实测（产品隔离 Host，空）：HOST 只读、空树、未发现设备、发送/新会话禁用；`product-host-empty.png`、
  `host/product-host-readonly.txt`、脱敏 discovery。
- 实测（fixture Host，有会话）：树/设备卡/日志流实时；`serial-log-1`，初始 1,000 行 + 900 行/s，
  客户端 2,000 行上限，可见行 B1740→B2063 持续推进；`fixture-host-live-1/2.png`、`fixture-load.log`。
- 限制：固定订阅第一个串口会话；多会话切换仅视觉；断线 1s 重连、snapshot 重新基线；不接 SSH 终端/写动作。

## 3. release 性能采样（口径与结果）

- release：首次全量 `cargo build --release` **395.5 s**；最终增量 20.8 s；exe **49,735,680 B**
  （含 Rune `tooling`，启用 `--frames/--trace`）。
- 环境：Ryzen Threadripper 1950X / 32 GiB / Radeon R5 430；单进程原型（无 Electron 分进程），
  “前端整树私有内存”= 进程 `PrivateMemorySize64`，不能与 Electron 多进程逐项等号。
- 负载：idle = 真实隔离 Host（空会话）；stream = fixture Host + 模拟串口 **900 行/s、~1000 字符/行、
  33ms 批**（对齐 `scripts/bench-log-render.mjs`，设备侧模拟，标注等价夹具）；scroll = release headless
  `log-2000` + 80 次滚轮、600 帧；startup = 3 次中位。

| 指标 | idle（真实 Host 空） | stream（900 行/s 夹具） |
|---|---|---|
| PrivateMemorySize64 | **156,704,768 B ≈ 149.4 MiB** | **201,285,632 B ≈ 192.0 MiB** |
| WorkingSet64 | 166,830,080 B ≈ 159.1 MiB | 212,869,120 B ≈ 203.0 MiB |
| GPU Dedicated / Shared | 62,476,288 / 43,606,016 B ≈ 59.6 / 41.6 MiB | 66,879,488 / 46,428,160 B ≈ 63.8 / 44.3 MiB |
| CPU（平均） | **0.0 s / 10 s → 0%**（低于分辨率） | **4.203 s / 20.612 s = 20.4% 单核** |
| 启动窗口可见（中位） | **135 ms**（135/135/136） | 136 ms（单次） |
| FIRST_SCREEN_MS（中位） | **179 ms**（155/179/182） | 224 ms（单次） |
| 滚动 frame cpu | — | **mean 2.059 / p50 1.421 / p95 6.890 / p99 10.073 ms**；除首帧外 1/599 帧 >16.67ms |
| 启动后 Private（可见后） | ~180.5 MB | — |

原始数据与脚本：`perf/`（README、summary/CSV、scroll err/trace）与 `scripts/perf-p4.ps1`。
限制：单次运行（启动 3 次中位）；未做冻结后的重复/配对矩阵；GPU 计数器是进程维度；stream 设备侧是模拟。

## 4. 未覆盖项 / 差异清单更新

- 仍缺：过滤浮层、历史/归档/全量日志查看器、退出主机、黑名单规则表、SSH 终端、真实设备/烧录；
  浅色仅主窗/设置/日志；IME **候选窗**未验；三键最小化/还原与拖拽/Aero Snap 未自动化。
- Host：只读且固定第一会话；不解析富事件（时间戳/HEX/过滤）；断线重连不做 since 回放；SSH 流未接。
- 性能：release 数值为单次参考，第四批冻结后按仓库 perf 口径做重复/配对；未测长时间 soak、4K/高 DPI 性能。
- 测试：Windows 全量 `npm test` 另有 4 项本批之前 HEAD（`35a3b36`）既有红——`host-composition`（项目级 token
  `sessions.list`）、`intermittent-tools`（open 参数断言漂移）、`skylight-migration`/`storage-root-migration`
  （POSIX 权限/路径假设）；已在 HEAD 干净 worktree 逐文件复现，与本批无关。本批把 encoding 守卫的
  Windows `ENAMETOOLONG` 修为 `git check-attr --stdin`。详见 `npm-test-summary.txt`。
- 差异：p1/p2/p3 闸门口径不变；p4 新增 `log-overflow` 场景（无视觉闸门，只验 key/挂载行）。
- 构建：release 因 tooling feature 比第三批 45.0 MB 增至 49.7 MB；正式发布可关 tooling。

## 5. 文件

- 源码：`app/src/host_source.rs`、`app/src/main.rs`、`app/Cargo.toml`（tooling feature）
- Host：`app/main.mjs`、`scripts/runtime-perf/fixture.mjs`、`test/host-instance.test.mjs`
- 脚本：`scripts/host-isolated.ps1`、`host-fixture-load.mjs`、`perf-p4.ps1`、`interaction-scroll-loop.json`
- 仓库：`.gitattributes`（补齐 `*.rs`/`*.toml`/`Cargo.lock`/`*.jsonl`/`*.py`；编码守卫转绿）与
  `test/encoding.test.mjs`（`git check-attr --stdin`，修 Windows 全仓路径的 `ENAMETOOLONG`）
- 证据：`evidence/p4/{overflow,host,perf}/`
