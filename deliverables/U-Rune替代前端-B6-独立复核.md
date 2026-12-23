# Rune 替代前端 B6 独立复核（item 134）

复核日期：2026-12-21（Asia/Shanghai）
复核对象：`rune-recon` 分支 B6 提交 **`344f79e`**（父 `e462542`，即 main `0eedd6a` 的同步合并）
复核角色：独立复核（未参与 B6 实现）；只读复核产品代码，未修改 B6 源码、报告与 `evidence/b6/`。

## 结论

**🟢 通过（隔离 Host + 模拟探针 + 测试 MCP 驱动边界内；无阻断项）。**

专家五项要求在现有隔离验证口径内均有可复核证据，且两轮正式入口 E2E 在复核环境独立复跑为
**19/19、36/36**。但以下边界必须保留、不得在 B8/真实硬件验收前被表述为“已验”：
真实 Agent CLI/真实对话、真实硬件/串口/SSH/OpenOCD、最终 v1.3 新树、快照淘汰/作用域不匹配路径、
`logs.prune` / `ssh.archive.now` 点击路径，以及“归档持久引用”的跨重启/关会话口径。详见 §6。

## 1. 复核方法与环境

- 基线：工作区干净，HEAD `344f79e`；`git diff e462542..344f79e` 仅涉及
  `deliverables/rune-prototype/app/src/{observe,history,display,host_source,host_adapter,main}.rs`、
  B6 脚本、`evidence/b6/` 与本报告；**未改 Node Host（`app/`）、`host/`、`mcp/`、`shell/`、
  `client.js`、`client-src/`、`package.json`**（`evidence/b6-review/scope.txt`）。
- 环境：WSL2 工作区 + Windows interop；Windows Node v24.15.0、Windows cargo 1.100.1；
  Rune 可执行文件 `D:\rune-target\debug\rune-skylight-prototype.exe`（复核时 `cargo build` 未触发
  重编译，可执行文件与当前源码一致）。
- 复核环境独立复跑（不使用 B6 worker 的结果文件作为输入）：

  | 命令 | 结果 | 证据 |
  |---|---|---|
  | `cargo test --target-dir D:\rune-target` | **74 passed / 0 failed** | `evidence/b6-review/cargo-test.txt` |
  | `cargo build --target-dir D:\rune-target` | **成功** | `evidence/b6-review/cargo-build.txt` |
  | `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | **37 passed / 0 failed** | `evidence/b6-review/guards.txt` |
  | `b6-e2e.mjs --round 1`（正式入口 + 隔离 Host + 测试 MCP） | **19/19 checks，ok=true** | `evidence/b6-review/round1/summary.json` |
  | `b6-e2e.mjs --round 2`（双窗 + 跨 16 条 + 归档失效） | **36/36 checks，ok=true** | `evidence/b6-review/round2/summary.json` |

  两轮的截图、actions/mcp/host/rune 日志、stats、window 脚本、几何均为本次复跑原件；
  临时 loopback token 已脱敏（`evidence/b6-review/README.md`）。复跑命令与结果行见
  `evidence/b6-review/e2e-repro.txt`。

## 2. 专家五项逐项核验

### 2.1 正式入口同运行期（四场景、双栏隔离、正文同源、展开零额外请求）

**入口与同运行期：有证据，附测试驱动边界。**

- `scripts/b6-e2e.mjs` 只启动 Rune 正式可执行文件（`RUNE_EXE`），环境仅保留
  `SKYLIGHT_HOME` / `USERPROFILE` / `HOME`，显式删除 `SKYLIGHT_SOURCE`、`SKYLIGHT_INSTANCE`、
  `SKYLIGHT_DISCOVERY`、`SKYLIGHT_DEBUG_SIM`、`SKYLIGHT_PERF_FEED`；未用 `--scene`/`--instance`
  （`b6-e2e.mjs:67-78, 252-259`）。
- `scripts/b6-fixture-host.mjs` 使用真实 `createMainHost` + 真实 `createHostServices`，暴露真实
  `/rpc`、`/mcp`；Rune 的 `devices.list/state` 与测试 MCP 的 `debug.*` 写进**同一份**
  `actions.log`（fixture Host 的 dispatcher 包装），说明窗口、MCP 与 Host 同运行期
  （`b6-fixture-host.mjs:23-28, 259-274, 360-367`；`round1/actions.log`、`round2/actions.log`）。
- Rune 截图显示 `HOST 已连接`；`rune-out.log` 的 `rune-script-done` 表明窗口脚本完整执行。
- **边界（如实记录）**：窗口点击由 Rune 内置 `--window-script` 测试驱动按控件 key 注入；
  该脚本被报告标注为“测试工具，不是产品开关”，不改变数据源或布局。严格口径下这不是真人点击，
  而是测试注入；本次复核接受其为输入驱动，但保留该边界。
- **边界（如实记录）**：Agent 侧是 Node 测试 MCP 客户端（`McpDriver`，真实 `/mcp` JSON-RPC），
  不是真实 Agent CLI/真实对话。B6 报告已明确“未使用真实 Agent CLI”。因此“与 Agent 同运行期”
  在**协议/进程边界**上成立，在**真实 Agent 集成**上未验。

**四场景：均有运行证据。**

| 场景 | 证据 | 结果 |
|---|---|---|
| Agent 未发起 | `round1/agent-idle.png`；`summary.scenarios.agentIdle` | `debugCalls=0`、`adapterSpawns=0`、`debugSessions=0`；窗口动作仅 `devices.list`（本拍尚无匹配设备） |
| 全程无人点击 | `round1/no-click.png`；`summary.scenarios.noClick` | 点击前窗口 shell 动作仅 `devices.list/state`；测试 Agent 已发起调用（`debugCalls=3`），窗口零 `debug.*` |
| 对话停止 | `round1/conversation-stop.png`、`conversation-stop-final.png`；`summary.scenarios.conversationStop` | `mcpCallsAtStop=3`、`mcpCallsAfterIdle=3`，停发后无新增调试调用 |
| 结束后查看 | `round1/after-end-before-expand.png`、`after-end-expanded.png` | Host 会话关闭后窗口仍展开 `b6-r1-capture-a`；展开窗口段仅 4 个 `devices.list/state` 轮询 |

**对话停止的边界**：该场景实际是测试驱动在指定时刻停发 MCP 调用后的静置断言，不是真实 Agent
会话停止事件；作为“窗口不因 Agent 静默而变化/不主动发起调试”的验证成立，作为真实对话停止
集成验证不成立。

**双栏隔离：有证据。**
`round2/dual-pane.png` 与 `round2/cross16-expired.png`：左窗 A 与右窗 B 各自独立展开；
A 的 `snap-1` 到期后左窗显示“正文不可用（快照已过期 snapshot-expired）”并保留
`op=b6-r2-capture-a · snapshot=snap-1 · state=expired`，右窗 B 的 `snap-2` 正文仍可用。
UI 状态按 `sessionId` 分别保存 `observe_reading/open`（`display.rs:715-1068`，
`main.rs` State 字段），互不串值。

**正文同源：有证据，但为“截图人工比对”而非程序断言。**
Host 侧 `debug_inspect` 对 `snap-1` 返回
`pc=0x42015a2b, ps=0x00060920, a1=0x3fcdb1a0`（`summary.sameSource.hostRegisters`）；
`round1/after-end-expanded.png` 与独立复跑的对应截图显示同一快照 `snap-1` 的
PC/PS/A1、stop/预算与缺失项（变量/任务 `elf-not-captured`、行号 `no-line-table`）。
窗口消费的是 `devices.state.recent.feedback.snapshotExcerpt`，Host 的 `debug_inspect` 读同一
快照存储；值一致。**缺口**：E2E 只断言 Host `debug_inspect.ok===true`，没有程序化比较窗口
渲染文本与 MCP 返回值，同源结论依赖截图人工比对（逻辑层由 `observe.rs` 单测覆盖）。

**展开零额外请求：源码成立，运行证据为“无新增请求类型 + 正常轮询节拍”。**
- 源码：`display.rs` 的展开/收起 `on_press` 只改 `observe_open/observe_reading` 本地状态
  （`display.rs:834-837, 940-952, 1028-1030`）；`observation_block` 只读 `s.store`，
  不调用任何 Host 命令。
- 运行：`round1/summary.sameSource.windowRequestsDuringExpand` 在展开窗口段
  （15.8–18.4s）只有 `devices.list, devices.state, devices.list, devices.state` 4 条，
  即两个 2s 轮询节拍；无 `debug.*`/硬件动作。**但**现有 check 只断言“每条都是设备只读轮询”，
  没有断言条数严格等于常规轮询数；严格证明“零额外”依赖源码与节拍一致性（本次复核认可）。

### 2.2 跨最近 16 条窗口级用例

**有证据，Host 数字与窗口截图均复现。**

- Host 侧（`round2/summary.cross16`，独立复跑同值）：
  `operationsTotal=19`、`operationsReturned=16`、`operationsTruncated=true`、
  `captureStillListed=false`；到期前 `debug_inspect` ok；到期后返回
  `ok:false / code:"expired" / message:"快照已过期" / details.reason:"snapshot-expired" /
  details.snapshotId:"snap-1"`。
- 窗口侧：
  - `round2/dual-pane.png`：A 的 capture 记录处于“已固定”展开，提示
    “该记录已滑出 Host 最近 16 条窗口；窗口侧保留引用，正文到期自动撤回，不显示旧值”，
    正文可见（`snap-1` 寄存器/源码/停止/预算）；B 窗同时可见。
  - `round2/cross16-expired.png`：到期后下一拍，A 记录保留
    `op=b6-r2-capture-a · snapshot=snap-1 · state=expired`，正文替换为
    “正文不可用（快照已过期 snapshot-expired）”，**不再显示 PC/寄存器旧值**；B 窗 `snap-2`
    正文仍可用。
- 逻辑层：`observe.rs` 的
  `cross_16_sliding_record_stays_expanded_then_withdraws_on_expiry_tick` 单测（`observe.rs:1527-1579`）
  覆盖“滑出后仍在缓存/置顶、到期下一拍 `withdraw_record` 清正文、场景行保留 op 且不含旧值、
  归档引用同样失效”。
- **缺口**：E2E 对窗口侧“固定展开/到期撤回/无旧值”的断言是**截图级**，没有读取 UI 树文本的
  程序断言；程序断言只覆盖 Host `debug_inspect` 与 Host `operations*` 数字。逻辑正确性由
  Rust 单测补足，但 B8 建议增加窗口文本/树断言。

### 2.3 归档语义

**有证据，附“本窗口”持久性口径缺口。**

- `history.rs` 历史查看：`logs.sessions` / `logs.settings` / `logs.read`（NDJSON 解码、
  base64、坏行计数、分页）与 `ssh.archive.get`；`archive.now`、`prune` 控件只在用户点击时
  经 `HostCommand::B6` 发往 Host（`history.rs:359-586`，`display.rs:2340-2639`）。
- `round2/history-archive.png`：`Debug 只读引用（本窗口）`列出
  - `op=b6-r2-capture-b · snapshot=snap-2 · 正文可用（Host 快照仍可读）`；
  - `op=b6-r2-capture-a · snapshot=snap-1 · 正文不可用（快照已过期 snapshot-expired）`，
    操作/快照标识保留；其余 halt/resume/open/close 显示“操作引用（无快照正文）”。
  画面同时显示 SSH 归档内容/元数据与 `logs.sessions/settings` 摘要。
- `round2/summary.scenarios.historyArchive`：`viewerActions` 为
  `devices.list, devices.state, host.status, logs.read, logs.sessions, logs.settings, sessions.list,
  ssh.archive.get`；`hardwareActions=[]`。打开历史/归档、读日志未新增串口/SSH/探针/OpenOCD/
  `debug.*` 动作。
- **边界（需口径确认）**：`Debug 只读引用` 的标题明确写“本窗口”，数据来自
  `observe.records` 的内存缓存；`apply_device_list` 在设备不再与打开中的串口会话匹配时
  清理该设备缓存（`observe.rs:398-415`），窗口重启/关闭串口会话后引用本身也不保留。
  因此：
  - 若专家第 3 项的“归档只承诺持久引用”指**跨重启仍保留 operationId/snapshotId 引用**，
    当前 B6 **不满足**，需要 Owner/协调者确认是否由 Host 归档承载、或调整报告措辞；
  - 若指**正文失效后仍保留标识并提示正文不可用**（本轮已验），则 B6 满足。
  B6 报告 §7 只把“跨重启/淘汰后**正文**”列为不要求，未明确“引用”也不持久，建议补充口径。
- **未验**：`logs.prune` / `ssh.archive.now` 控件本轮 E2E 未点击（只验证了不点击路径）；
  快照 `evicted`/`mismatch` 路径只有代码与（部分）单测，没有 E2E；SSH 归档是夹具投影
  （`getSshTerminalArchive`/`archiveSshTerminal` 注入），非真实 Host 归档/真实 SSH。

### 2.4 验证边界（隔离 Host + 模拟探针，无真实硬件）

**成立。**

- `b6-fixture-host.mjs`：串口传输为内存 `FakeTransport`（`write()` 只记录缓冲，不打开系统串口）；
  调试适配器为 `node.exe` 执行仓库内 `test/fixtures/debug-fake-openocd.mjs`（子进程 + 127.0.0.1
  TCP 假 OpenOCD），两台模拟探针 MAC `CC:68:C7:8D:B4:0C` / `D4:11:22:33:44:55`；SSH 归档/会话
  为 Host 注入投影，不发 SSH 连接（`b6-fixture-host.mjs:88-115, 121-236`）。
- 两轮 `actions.log` 无 `serial.open/write/read/snapshot/wait/raw.read/flash`、无
  `ssh.open/write/exec/snapshot/read/wait/interrupt/resize`；`hardwareShellCalls=[]`。
  B6 脚本中没有 `serialport`/`ssh2`/`node-pty`/Electron 引用（`evidence/b6-review/source-audit.txt`）。
- 未接真实硬件/串口/SSH/OpenOCD；真实硬件按原授权边界另行进行。

### 2.5 Electron 线

**成立。** B6 E2E 只启动 Rune 正式可执行文件，没有 Electron/`client.js`/`shell/main.mjs`
参与（`b6-e2e.mjs`、`b6-fixture-host.mjs`、`b6-shot.ps1` 均无 Electron 引用）；证据与请求计数
均来自 Rune 窗口 + 真实 Host。未以 Electron 线通过替代 Rune 验收。

## 3. 代码级核验

- `observe.rs`：只消费 `devices.list/devices.state` 的 `recent.feedback`/`debugOperations`；
  按 `operationId`（无则 `operationKey`，再退化为动作/阶段/时间/文本哈希）合并；每设备最多 64 条；
  `visible_records` 把滑出最近 5 行的展开记录置顶（`observe.rs:910-934`）；`validate_cached_snapshots`
  按 `expiresAt`/Host `expired` 裁决，`withdraw_record` 清空 `snapshot_excerpt` 并保留
  `snapshot_id`/`operation_id` 与提示（`observe.rs:727-792`）；`scene_lines` 在正文不可用时走
  `(Some(snapshot_id), _)` 分支，只显示提示与标识，不渲染旧寄存器（`observe.rs:1242-1260`）。
  单测覆盖 12 项（含跨 16 条、无截止时间未知、Host 报过期撤回、同源缺失项）。
- `history.rs`：只经 `host_source` 白名单信封发 `logs.*`/`ssh.archive.*`；`parse_*` 对缺失字段
  不补造；`archive_failure_text` 保留域码；`apply_result` 按请求号匹配，忽略过期回包。
- `host_source.rs`：`ALLOWED_RPC_ACTIONS` 精确白名单（含 B6 的 8 个只读/历史动作）；
  源码守卫测试固定白名单与 `rpc/rpc_envelope` 调用点，禁止未授权写动作与所有 `debug.*`
  （`serial.flash` 与 B6 的 `logs.prune`/`ssh.archive.now` 为显式白名单例外）；`device_poll_loop`
  每 2s 先 `devices.list`、再对匹配串口会话的设备各 `devices.state` 一次；没有匹配设备时不发
  `devices.state`；历史/归档请求走独立小队列线程（容量 4），不阻塞输入/会话命令。
- `display.rs`：状态条/展开记录/只读现场/双窗紧凑条/历史对话框；所有展开、切换、滚动均为
  本地状态；历史对话框的 prune/archive.now 只在按钮 `on_press` 发命令。
- `host_adapter.rs`：B6 事件接入；`apply_sessions` 清理不再存在的会话的 `observe_reading`。
- 契约差异（只记录、未改 Host）：无 `ssh.archive.list`（窗口用 `sessions.list` 枚举 SSH 入口）；
  `logs.read` 参数表未列 `projectKey` 而 handler 读取（已核对 `host/actions.js` 的
  `P_LOGS_READ` 与 `projectKeyOf(ctx)`）；串口端点未绑定时的受限回退；`prune`/`archive.now`
  未点击。上述与报告 §6.1 B6 的描述一致。

## 4. 独立复核对 B6 worker 自报数字的核对

| B6 worker 自报 | 复核读数（worker 原件） | 复核环境独立复跑 |
|---|---|---|
| round1 19/19 | `summary.checks=19, ok=true`，无失败项 | **19/19，ok=true** |
| round2 36/36 | `summary.checks=36, ok=true`，无失败项 | **36/36，ok=true** |
| 窗口侧 `debug.*` shell=0 | `zeroDebugAudit.shellDebugCalls=[]`（两轮） | 同左；debug entry 全部为 `clientKind=mcp` |
| cargo 74/74 | `cargo-test.txt` 74 passed | **74/74** |
| 守卫 37/37 | `guards.txt` 37 passed | **37/37** |
| 跨 16 条 19 total/16 returned/truncated | `cross16` 同值 | 同值；`captureStillListed=false`，到期 `expired` |
| 归档 A 失效/B 可用 | `history-archive.png` 同画面 | 同画面（独立复跑截图一致） |
| 历史/归档硬件动作 0 | `hardwareActions=[]` | 同左 |

两轮请求计数（worker 原件）：round1 `actions.total=54`（rpc 13 / shell 37 / debug 4），
round2 `actions.total=165`（rpc 19 / shell 122 / debug 24）；shell 动作集合两轮均只有
`devices.list`/`devices.state`。复核环境复跑为 53/164，动作集合与 `debug` 归属相同（时序差异
导致 1 条轮询差异，不影响结论）。

## 5. 变更范围核验

`git diff e462542..344f79e`：

- 仅 `deliverables/rune-prototype/app/src/` 的 B6 六个 Rust 文件、B6 三个脚本、`evidence/b6/`
  和本报告；
- `git diff --name-only e462542..344f79e -- app host mcp shell client.js client-src package.json`
  **为空**：Node Host、Electron 壳/客户端、MCP、打包入口均未改；未改其他工作区、未 push、
  未合 main、未安装/打包。
- 报告 §6.1 的“未改”声明与实际 diff 一致。

## 6. 未验边界与缺口（不得表述为已验）

1. **真实 Agent CLI/真实对话**：驱动为测试 Node MCP 客户端；四场景的“对话停止”是脚本停发
   MCP 调用后的静置，不是真实 Agent 会话停止。真实 Agent 环境未提供。
2. **真实硬件/串口/SSH/OpenOCD**：全部为隔离 Host + 内存串口 + 假 OpenOCD + SSH 投影；
   真实硬件按原授权边界另行进行。
3. **最终 v1.3 新树**：本轮基线是 `e462542`（main `0eedd6a` 合并树）；最终含
   `devicebar-electron` v1.3 冻结后的新树复核归 B8。
4. **归档“持久引用”口径**：`Debug 只读引用（本窗口）` 是窗口内存视图，窗口重启/关闭串口会话
   后引用不保留；若“持久引用”要求跨重启，当前不满足，需 Owner/协调者确认口径。报告 §7 只
   明确“跨重启/淘汰后正文”不要求，未明确引用。
5. **快照淘汰/作用域不匹配**：代码支持 `evicted`/`mismatch` 并给提示，但本轮 E2E 只覆盖
   `expired`；无淘汰场景 E2E。
6. **`logs.prune` / `ssh.archive.now`**：控件已接入白名单，但两轮 E2E 均未点击；写路径
   （删除/落归档）未验证。
7. **窗口侧断言的程序化程度**：跨 16 条“固定展开/到期撤回/无旧值”、同源正文、归档失效提示
   主要依赖截图（人工比对）+ Rust 单测；E2E 没有读取 UI 树文本做自动断言。B8 建议补
   `--tree`/文本断言。
8. **输入方式**：窗口点击由 `--window-script` 测试驱动注入，不是真人点击；数据源未被切换。
9. **证据脚本小问题**：
   - `zeroDebugAudit` 只检查 `entry=shell` 的 `debug.*`，未把 `entry=rpc` 的窗口动作纳入
     同一断言；本次复核另行确认所有 `debug.*` 行 `clientKind=mcp`、`rpc` 行无 `debug.*`，
     结论仍成立，但建议 B8 把“所有非 MCP 客户端的 debug 动作=0”写成断言。
   - `summary.scenarios.dualPane.windowDebugCalls` 实际统计的是 MCP `debug` 行数，不是窗口
     shell 调试调用；命名易误读。
   - `no-click` check 名为“window made no debug calls”，条件同时包含 `debugCalls>0`
     （证明 Agent 已发起），语义可再精确。
   - `b6-e2e.mjs` 的 `finishEvidence()` 会把临时 loopback token 原样写入
     `summary.json`/`fixture.json`；worker 证据与本次复跑均为手工脱敏，建议脚本自动脱敏。
10. **真实 Host 归档/SSH**：SSH 归档/会话为夹具注入，未验真实 Host 归档、真实 SSH 与
    真实密钥/指纹。

## 7. 结论与建议

- 在 B6 约定的隔离验证边界内，专家五项均有实现与可复核证据；两轮正式入口 E2E 在复核环境
  独立复跑一致（19/19、36/36），窗口侧 `debug.*` 与历史/归档硬件动作均为 0，跨 16 条与
  归档失效语义的 Host 数字和窗口截图均复现。**未发现阻断项。**
- 不建议把本次结果扩展为“真实 Agent/真实硬件/最终 v1.3 新树已验”；B8 仍需按 §6 逐项复核。
- 建议协调者/Owner 先确认“归档持久引用”的跨重启口径；若要求跨重启保留引用，应由 Host
  归档承载或在报告中明确本轮只承诺窗口内引用，并同步修订 `evidence/b6/README.md` §4 的
  “持久引用”措辞。
- 建议 B8 加强：窗口 UI 文本/树断言、`evicted/mismatch` 场景、prune/archive.now 点击路径、
  非 MCP 客户端 debug 动作的全局断言、E2E token 自动脱敏。

## 8. HEAD 与工作区

- 复核开始时 HEAD：`344f79ebdf19a36c96191e99d0e60cd262914cd3`（分支 `rune-recon`，工作区干净）。
- 本报告与 `evidence/b6-review/` 为复核新增；复核提交后的 HEAD 与工作区状态见提交
  `worker_done` 与 `git log`/`git status`（提交信息为中文，不改产品代码与 `evidence/b6/`）。
