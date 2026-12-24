# U-调试专项 item 117 后续报告（离线软件残余 + 逐项结论）

- 日期：2026-12-24
- 工作区：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-followup-117`（分支 `debug-followup-117`）
- 基点：`git merge-base main HEAD` = `git rev-parse main` = `267bbcc1748f9fe27ce81536770b240aa366fe40`（开工与交付前均核对，HEAD 未落后于 main）
- 范围：仅离线软件实现与测试（假 OpenOCD 工具、自起回环 TCP、隔离临时目录）；**未接真实串口/目标板、未启动真实 OpenOCD、不改驱动/安全/Flash、未碰 G030 与用户数据、未开窗/截图、未杀任何 owner 进程、未 merge/push**。
- 提交：`4bc5721`（host 实现）、`9070600`（测试与假工具）、本报告提交（`git log` 可查）。

> 代码映射说明：v1.3 清理（`5e6ba9b`）已删除旧的 `host/debug-service.js`、`host/debug-openocd-service.js`、`host/debug-sim-adapter.js` 等。当前真调试后端为五工具服务 `host/debug-tool-service.js`，复用 `host/debug-session.js`（`DebugSession`）、`host/debug-openocd-adapter.js`、门禁 `host/debug-gate.js`；旧适配器 `probe`/`status` 方法已不存在（`request` 对未知方法回 `session/validation-failed{reason:'unknown-method'}`），旧 `status` 语义由 `debug_session state(refresh:true)` 承担。

---

## 1. 逐项结论表（8+ 项）

| # | item 117 项 | 本轮结论 | 证据 / 测试 | 未做与所需授权 |
|---|---|---|---|---|
| 1 | **R1** settle 窗口内工具/链路死亡仍回 `open ok`，服务把死工具登记在线 | **已修**（适配器 + 服务层回归） | `host/debug-openocd-adapter.js:1096,1107,1126,1145,1221`；`test/debug-openocd-adapter.test.mjs:463,484,503`；`test/debug-item117-followup.test.mjs:158,176`；Windows 适配器 21/21、followup 8/8、debug 163/163 全绿 | 无硬件；实机待 Phase B |
| 2 | **R3** 后续 probe/capture halt 污染 connection 证据 | **已修**（按连接窗口分段 + 新字段 `haltObserved/haltObservedPc`；六轴口径对齐） | `host/debug-openocd-adapter.js:55,295-310,691-760,2274`；`host/debug-tool-service.js:1858-2012`；`test/debug-openocd-adapter.test.mjs:515,533`；`test/debug-item117-followup.test.mjs:187` | 无硬件 |
| 3 | **N1** 隔离根只校验不指向真实根，未拒绝其子目录/符号链接/`..` | **已修**（realpath + 分段解析 + 前缀包含 + 大小写/分隔符 + 祖先解析；仅对真实 home 下的系统 temp 做豁免，`.dsh`/Skylight 根不豁免） | `host/debug-gate.js:27,39,90,138`；`test/debug-service.test.mjs:267`（WSL/Windows 13/13） | 无硬件 |
| 4 | **N5** status/state refresh 与 run 前 `targets` 链路复核不在 `DebugSession` 单在途/取消统计内；与 close 并发 | **已修**（统一 `executeSessionCommand` 同步关闭守卫 + `executeCancellable` 外部取消轮询；所有会话命令与 close 清理走同一计数；`inFlightSessionCommands` 统计） | `host/debug-tool-service.js:794-860,2122-2123,2334,2354,2384,3010,3319,3560,3614,3710-3997,5654`；`test/debug-item117-followup.test.mjs:212,245,288` | 无硬件 |
| 5 | **N4** Windows 父进程先退留下脱离孙进程，`taskkill /T` 失效 | **已修**（Windows Job Object `KILL_ON_JOB_CLOSE` + 显式 `TerminateJobObject` + 异步 `taskkill /T /F` 兜底；复用既有 `koffi` 依赖，无新原生编译依赖；仅回收自己 spawn 的进程） | 新增 `host/debug-process-tree.js:38,69,86,151,167,178,191`；`host/debug-openocd-adapter.js:27,293,487,603-663,852,2184`；`test/debug-openocd-adapter.test.mjs:549,566`（win32 真脱离孙进程对照）；假工具 `test/fixtures/debug-fake-openocd.mjs:541,548,558,582` | 仅 Windows Node 验证；POSIX 保持独立进程组原逻辑；Host 硬崩溃场景见 §3 结论（未证明） |
| 6 | **N6** 回环监听严格性（`bindto 127.0.0.1` 仅参数保证） | **结论 + 离线测试 + 记录 Phase B 接口**：启动参数含 `bindto 127.0.0.1`；离线用自起 `127.0.0.1` TCP socket 验证 OS 级断言方法（Windows `Get-NetTCPConnection -State Listen`，POSIX `ss`/`lsof` 兜底）；Phase B 脚本已有同构断言 | `host/debug-openocd-adapter.js:86`；`test/debug-item117-followup.test.mjs:354,391`；`scripts/debug-d4/run-s3-phase-b.mjs:389,402-414,1113-1125,1544-1550` | **真实 OpenOCD 监听地址仍需实机 Phase B**（需 owner 硬件授权）；离线只证明断言方法与假工具参数 |
| 7 | **R2** settle（默认 500ms）之后才到的日志，open 快照仍 unknown | **结论 + 文档说明（不改守卫/不伪造）**：adapter 级 `connectionLogSettleMs` 可配置，默认 500ms；service 使用默认值并把实际等待写入 `startup.connectionLogSettleMs`；晚于 settle 但早于首条 halt/capture/step/reset 的日志仍锁存到 adapter 证据，但 open 快照冻结为 unknown，不伪造；后续 `state(refresh)` 只读观察 | `host/debug-openocd-adapter.js:46-47,226,247,1082,1295-1301`；`host/debug-tool-service.js:1791-1811,2028`；既有 `test/debug-openocd-adapter.test.mjs:312,334`；新增 `:533`；`test/debug-item117-followup.test.mjs:187` | 真实 OpenOCD 日志时序与窗口是否需调大需 Phase B 实测（需 owner 硬件授权） |
| 8 | CPU1 `Unexpected OCD_ID=0` / `Examination failed` | **代码结论 + 只读防护测试**：CPU1 失败不被当成 CPU0 失败；open 不主动对 CPU1 发 examine/halt/reset；核心操作显式选择 `esp32s3.cpu0`；CPU1 始终 `unknown`、`dualCoreClaim:false`；`core:1` 在服务层触达适配器前拒绝 | `host/debug-openocd-adapter.js`（CPU0 选择与 state 证据）、`host/debug-tool-service.js:1035-1036`（`evidenceReasonForCpu1`）；`test/debug-item117-followup.test.mjs:318`；假工具 CPU1 日志 | **真机证据暂缓**：需 owner 硬件授权后按 Phase B 采集真实 CPU1 日志；不改硬件/安全语义 |
| 9 | 连接期 halt / Reset cause 21 归因、是否无扰 | **结论（未证明，不承诺无扰）**：适配器只记录日志中观测到的 `haltedDuringConnect/haltedPc/resetCause` 与时间窗口；不能区分 OpenOCD 导致还是前序 USB reset 导致；S1/S2 已见 Reset cause 21 `USB UART reset` 与 halt；本报告仅把“观测到”与“归因”分开 | `host/debug-openocd-adapter.js:691-760,1082`；D4 评审 §残余 3、D4 报告 §409 | **需实机 Phase B 归因**（owner 硬件授权 + USB 抓包/上电时序证据） |
| 10 | 完整 OpenOCD/run/close 原始日志出口 | **结论 + 暂缓**：当前无 MCP/审计原始日志出口。`host-audit.js` 仅写白名单引用（2000 条环形）；适配器仅内存有界尾（`output()`/`diagnostics()`，无全量文件 sink）；`debug-tool-service.js` 与 `host-server.js` 均未暴露二者；`runtime` 仅 `pid/tclPort/source`。Phase B 脚本期望的 `openValue.runtime.logTail` 在当前 main 服务上实际为空 | `host/debug-openocd-adapter.js:492,503`；`host/debug-tool-service.js:2028-2032`；`scripts/debug-d4/run-s3-phase-b.mjs:1107`、`run-d4-e2e.mjs:374`；全仓 `grep logTail` 仅这两处消费 | **暂缓原因**：默认 MCP 载荷不能泄漏宿主路径，原始 OpenOCD 日志可能含配置/可执行路径；需脱敏与落盘策略设计（见 §3.4 最小计划）。不涉新权限，需 owner 产物面设计确认 |
| 11 | 窗口 stale / 52 字符截断 / Host 硬崩孤儿 | **结论 + 文档说明**：① stale 为既有轴 TTL 显示策略（`unknown(stale)` + `lastObservation`），Host 不伪造；② 当前 Electron/Rune 前端无 52ch 截断（唯一截断为 `client-src/model/device-status-model.js:183` 的 512 字符；设备摘要栏已移除）；52ch 属旧版摘要栏展示策略；③ Host 正常关闭 `dispose()` 会关闭会话/适配器；**Host 硬崩孤儿未证明**——N4 的 Job 在适配器显式 `close` 时由 `TerminateJobObject` 回收，但本机 spike 中仅 `CloseHandle(job)` 未确认能回收脱离孙进程，不能把“Host 进程被杀后 Job 自动清理”当已证事实 | `host/device-observation.js`；`host/device-actions.js:460-461`；`client-src/model/device-status-model.js:183`；`host/debug-tool-service.js` dispose 路径；`deliverables/U-移除设备摘要栏-报告.md` | **Host 硬崩孤儿需后续独立设计**（supervisor/启动对账表 + 实机验证）；本轮无硬件、不改进程模型 |
| 12 | receiver 镜像由外部写入，哈希未校验 | **结论**：当前 main 的 debug 链路完全没有写镜像/flash/load 动作（仅 open/state/capture/live-read/halt/resume/step/reset/bp/wp），因此不存在“debug 接收镜像哈希校验”；`serial_flash` 仅在 `plan` 计算本地文件 SHA-256（`host/flash-tool.js:469`）并暴露 `sha256/hash/firmwareHash`，`verify` 默认 true（`esptool --verify`），`verify:false` 走 `--no-verify`；**main 上不存在 `expectedSha256` 参数**（只在未合入的 `device-lifecycle-stage2/stage3` 分支 `4e1b10c`/`361b647`，`git merge-base --is-ancestor` 为否）；`host/debug-elf.js:141` 只对本地 ELF 算 SHA-256，服务置 `elf.match.verified:false`，不读目标 firmware build-id/镜像 | `host/flash-tool.js:469`、`host/debug-elf.js`、`host/debug-tool-service.js`（ELF match）、`git merge-base --is-ancestor 4e1b10c main` | **暂缓**：目标板镜像哈希校验需硬件读取目标镜像/build-id（owner 硬件授权）；`expectedSha256` 加强需合入 stage2/3 或单独变更，且不得改 Flash 安全语义；S1/S2 已如实记“设备镜像哈希未校验” |

---

## 2. 本轮修复详情（文件 / 行号 / 行为）

### 2.1 R1：settle 内工具/链路死亡不再 `open ok`

- 文件：`host/debug-openocd-adapter.js`
  - `failOpen`（:1096）：统一清理并装饰失败结果（关闭窗口、清理进程/连接）。
  - `livenessFailure`（:1107）：`exitInfo !== null || failed !== null` 判工具死亡 → `device/outcome-unknown{reason:'tool-crashed'}`；链路失败/无 socket → `tcl-link-failed` / `tcl-link-closed`。
  - `classifyLinkDeath`（:1126）：链路死亡时给 child `exit` 事件最多 250ms 到达窗口，崩溃归类 `tool-crashed`，纯断链归类 `tcl-link-closed`。
  - `waitConnectionLogs`（:1145）：初检、tick、settle 事件与 exit/socket 唤醒均检查死亡/断链，立即结束 settle 并返回失败。
  - `openImpl`（:1221）：spawn 后/连接后/targets 后/settle 后/返回前逐点复核，任一失败走 `failOpen`，不返回 `ok:true`。
  - `forceKill` / `runTaskkill`（:603-663）：改为异步 `spawn` 执行 `taskkill /T /F`，不阻塞事件循环；等待根退出与 Job 清空。
- 测试：`test/debug-openocd-adapter.test.mjs:463,484,503`；`test/debug-item117-followup.test.mjs:158,176`。
- 假工具：`test/fixtures/debug-fake-openocd.mjs:20,566,573`（`crash-during-settle` / `link-drop-settle`，`FAKE_SETTLE_FAIL_MS`）。
- 结果：open 返回失败（`state_unknown`，reason `tool-crashed` 或 `tcl-link-closed`）；服务层 `sessions=0`、设备列表空、适配器 `processes=0`、`opened=false`、`timers=0`、`pending=0`，进程已死；不再登记在线设备。

### 2.2 R3：halt 证据按连接窗口分段

- 文件：`host/debug-openocd-adapter.js`
  - 连接窗口：`connectWindowOpen`（:296-297）自 spawn 起，至首次 `halt/capture/step/reset` 命令（`CONNECT_WINDOW_END_METHODS` :55，`request` :2274）或 close/失败（:1097）关闭。
  - `applyLogText`（:691）：窗口内命中的 halt → `haltedDuringConnect/haltedPc`；Reset cause → `resetCause`；窗口关闭后的 halt 只写 `haltObserved/haltObservedPc`（:309-310），绝不回写 connection 证据；`scanIdentityTail`（:730）只补扫身份字段（版本/序列号/CPU0 examined），不重扫 halt。
  - `connectionEvidenceSnapshot`（:1082）：open 证据快照只含连接窗口证据。
- 服务口径：`host/debug-tool-service.js:1858-2012` 的六轴/停止影响只用 open 时冻结的 `opened.value`（`evidence.haltedDuringConnect`），后续 `state(refresh)`/capture 不篡改 open 快照；`capture` 的 halt 结果用 `haltObserved` 单独表达。
- 测试：`test/debug-openocd-adapter.test.mjs:515`（no-connect-halt：后续 halt 只记 `haltObserved`）、`:533`（既有 B2 连接期晚到日志仍归 connection 证据，服务六轴一致）；`test/debug-item117-followup.test.mjs:187`（正常 halt 写 `cpu=halted`；后续操作不污染 `connectionEvidence`）。
- 既有的 B2 晚到日志用例（`:312,334`）保持通过。

### 2.3 N1：隔离根拒绝真实根及其全部子目录

- 文件：`host/debug-gate.js`
  - `isWithinOrEqual`（:27）：基于 `relative` 的分隔符边界前缀包含；`normCase`/`samePath` 处理 Windows 大小写与尾分隔符。
  - `canonicalPath`（:39）：逐段 `realpathSync.native`，对不存在尾段做词法拼接；中途悬空/指向链接用 `lstatSync`+`readlinkSync` 词法展开（最多 32 跳）。
  - `realUserDataRoots`（:90）：真实 home（`subtree:true, homeRule:true`）、`home/.dsh`、Windows `AppData/{Roaming,Local}/{Skylight,skylight,Programs/Skylight}` 及环境变量变体；temp 基（`tmpdir()` 与 `TEMP/TMP` canonical/lexical）。
  - `isolatedDebugHomeProblem`（:138）：同时检查 lexical 与 canonical；仅“真实 home 下的系统 temp”豁免（`homeRule`），`.dsh`/Skylight 根不豁免；拒绝真实本根、任意子目录、`<home>/../outside` 回绕、指向真实根内（含不存在尾段）的符号链接/junction。
- 测试：`test/debug-service.test.mjs:267`（真实根自身、尾分隔符、`<home>/any-subdir-not-created`、`<home>/.dsh/deep/dir`、`<home>/subdir/../inner`、Windows 大写、`<home>/../outside` 允许、链接到 home 及不存在子目录、链接到 `.dsh`、Windows junction；POSIX 悬空链接；temp 下正向案例；`debugOpenOcdEnabled`/`debugGateProblem` 同步拒绝）。
- 结果：该文件 13/13 通过（WSL 与 Windows Node）。

### 2.4 N5：status/state 刷新与 pre-run `targets` 纳入会话在途/取消/关闭

- 文件：`host/debug-tool-service.js`
  - `executeSessionCommand`（:830）：同步检查 `closingProblem`（除非 `allowDuringClosing`）与 session 状态（非 open 回 `stale_session`，reason `session-isolated|session-closed|session-closing`），随后立即 `session.execute`，中间无 await；`activeSessionCommands` 计数（:829, :846-852）在 finally 递减；`stats().inFlightSessionCommands`（:5654）。
  - `executeCancellable`（:794）：局部 `AbortController`，初检 `ctx.cancelRequested()`/`ctx.signal`，并以 20ms unref 轮询 `ctx.cancelRequested()` 触发本地 abort，使 FINISH 策略的调试动作（外部 signal 只置 `cancelRequested`）也能真正取消只读 `state`/pre-run 复核/live-read/halt/resume。
  - 接入点：`state(refresh)` :2122-2123；close 清理断点/观察点/resume :2334,2354,2384（`allowDuringClosing:true`）；live-read :3010；capture 预检 `state` :3319；halt :3560；resume :3614；reset/step/bp/wp 仍走 `executeSessionCommand` :3710-3997。
  - 只读性保持：无隐式 halt/reset；取消只回 `cancelled`/`state_unknown` 并按既有契约处理链路污染。
- 测试：`test/debug-item117-followup.test.mjs:212`（state refresh 在途 + 并发 state 回 busy/command-in-flight + 外部 abort → cancelled + 统计归零 + 干净 close）、`:245`（close 与在途 status/断点清理并发：新 state 被 `stale_session/session-closing` 拒绝；无 `command-in-flight`；`adapterClosed:true`；`sessions=0`/`inFlight=0`）、`:288`（capture 预检 `state` 在途 1、并发 busy、abort 后 `capture` 失败并排空）。
- 说明：`:245` 用例中 close 结果可能因取消毒化适配器链路按既有契约回 `state_unknown{tcl-link-closed}`；测试明确断言“无 command-in-flight、adapter 已关闭、计数归零”，不伪造 ok。

### 2.5 N4：Windows 进程树（含脱离孙进程）回收

- 新增：`host/debug-process-tree.js`（懒加载既有 `koffi`，不新增依赖）
  - `createWindowsJobApi`（:38）：`CreateJobObjectW` / `SetInformationJobObject(job,9,buf,144)`（`LimitFlags=KILL_ON_JOB_CLOSE` 写偏移 16）/ `QueryInformationJobObject(job,1,buf,48)`（`ActiveProcesses` 偏移 40）/ `AssignProcessToJobObject` / `TerminateJobObject` / `OpenProcess(0x1101)` / `CloseHandle`。
  - `createProcessTreeTracker`（:69）：`createForPid`（:86，失败只记录 `lastError` 不抛）、`activeProcesses`（:151）、`terminate`（:167，显式 `TerminateJobObject`）、`disposeHandle`（:178，幂等）、`stats`（:191）；POSIX 为 no-op。
- 适配器：`host/debug-openocd-adapter.js:27,293,487,603-663,852,2184`。spawn 后 `createForPid(child.pid)`；`forceKill()` 在 win32 先 `processTree.terminate(1)` 再异步 `taskkill /T /F`，轮询 Job 活跃进程至 0 后 `disposeHandle`，返回 `rootExited && jobClean`；`closeImpl` 在根进程已退但 Job 仍有残留时也走 `forceKill` 清理。
- 假工具：`test/fixtures/debug-fake-openocd.mjs:541,548,558,582`（`orphan-grandchild`：`targets` 时用 PowerShell `Start-Process` 起脱离孙进程并打印 pid，随后根进程 80ms 退出）。
- 测试：`test/debug-openocd-adapter.test.mjs:549`（win32，`orphan-grandchild`：open 失败后 `jobAssignedRootPid` 非空、孤儿 pid 死亡、`jobHandleOpen:false`）、`:566`（对照：未挂 Job 时孤儿确实存活，可显式回收；证明场景真实性）。
- 自清理：测试最后关闭适配器并回收自己的孤儿；全量运行后无残留。
- 不误杀：只回收自己 spawn 的根 pid 树/Job 成员，不按进程名杀。

### 2.6 N6：回环监听严格性（离线断言方法 + Phase B 接口）

- 现状：适配器启动参数含 `'-c', 'bindto 127.0.0.1'`（`host/debug-openocd-adapter.js:86`），且连接目标为 `127.0.0.1` 的 Tcl 端口（适配器既有测试覆盖）。
- Phase B 脚本已有 OS 级监听断言接口：
  - `scripts/debug-d4/run-s3-phase-b.mjs:402-414`：PowerShell `Get-NetTCPConnection -State Listen -OwningProcess $targetPid` 输出 `localAddress/localPort/owningProcess`；固定端口 3333/4444/6666 检查。
  - `:1113-1125`：要求恰好 1 个 OpenOCD 进程；pid 监听 ≥1 且全部 `localAddress === '127.0.0.1'`；包含本次 Tcl 端口；无 gdb/telnet 类固定端口。
  - `:1544-1550`：多采样汇总 `listenerLoopbackOnly`、`fixedPortsClosed`、`zeroRuntimeAfterClose`。
- 新增离线测试：`test/debug-item117-followup.test.mjs:354`（调用 `listLoopbackListenersOs` :391：Windows 用 `Get-NetTCPConnection -State Listen` + `LocalAddress/LocalPort`，POSIX 用 `ss -H -ltn`/`lsof` 并标平台口径）。测试先断言服务实际传入的 open 参数含 `bindto 127.0.0.1`，再自起 `net.createServer().listen(0,'127.0.0.1')`，用 OS 查询断言该端口的监听行全部为 `127.0.0.1`，且不存在 `0.0.0.0`/`::`/`::1` 行。Windows 实测通过。
- 结论：**离线已证明**——参数、连接目标、OS 查询断言方法可靠、Phase B 脚本具备同构断言；**尚未证明**——真实 OpenOCD 进程的真实监听地址（本环境无真实 OpenOCD/板，需 owner 硬件授权跑 Phase B 后由该断言出具证据）。未修改 Phase B 脚本。

### 2.7 R2：500ms settle 窗口文档说明（不放宽守卫）

- 窗口可配置：`DEBUG_OPENOCD_CONNECTION_LOG_SETTLE_MS = 500`（`host/debug-openocd-adapter.js:46-47`），`createOpenOcdAdapter` 选项 `connectionLogSettleMs`（:226,247）；`createDebugToolService` 未覆盖该选项（使用默认 500ms，`host/debug-tool-service.js:1791-1811`）；`open.startup` 记录实际 `connectionLogSettleMs` 与 `connectionLogsObserved`（:1295-1301）。
- 晚到日志语义：
  - 早于 settle 结束：进入 `connectionEvidence`，open 快照/六轴一致。
  - 晚于 settle 但在首条 `halt/capture/step/reset` 前到达：适配器持续扫描并锁存到 `connectionEvidence`，但 `open.value` 已冻结，因此服务 open 快照 `cpu` 仍可能是 `unknown(cpu-state-not-observed)`——保守“未知”，不伪造 `halted`；之后可只读 `debug_session state(refresh:true)` 观察实际 `curstate`，不会隐式 halt/resume。
  - 首条命令之后到达的 halt：只进 `haltObserved`（R3），不污染连接证据。
- 测试证据：既有 `test/debug-openocd-adapter.test.mjs:312`（300ms 晚到 + settle 700ms 捕获）、`:334`（settle 100ms、日志 400ms：open 快照 `connectionLogsObserved:false`，之后 `diagnostics` 锁存）；新增 `:533` 核对服务六轴口径一致。
- 守卫：未改 `host/mcp-face.js`、未改 12,288 B 预算守卫、未放宽任何结构守卫。Phase B 若真实日志慢于 500ms，须按 D4 报告 §12.3 记录实际值并以证据决定是否调大 adapter 选项（本轮不动默认值）。

---

## 3. 其余 item 117 项逐项结论

### 3.1 CPU1 `Unexpected OCD_ID=0` / `Examination failed`

- 代码事实：适配器 `openImpl` 不向 CPU1 发 examine/halt/reset；CPU1 结果只从日志锁存 `cpu1Examination`；`state` 对 CPU1 返回 `unknown`（reason `examination-failed` 或 `not-examined`）；核心操作前显式选择 `esp32s3.cpu0`；服务对 `core !== 0` 直接拒绝（`unsupported`/`core-not-examined`），`dualCoreClaim:false`；reset 结果携带 `crossCore:{cpu1:'unknown', note:'reset may affect both targets; CPU1 state is not claimed'}`。
- 测试：`test/debug-item117-followup.test.mjs:318` 用假工具打印 CPU0 `Examination succeed`、CPU1 `Unexpected OCD_ID = 00000000`/`Examination failed`：open 成功、CPU0 可操作；CPU1 轴 `unknown`；对 `core:1` 的 halt/resume/step/reset/breakpoint_set 均被拒；日志中无 CPU1 Tcl 命令；`processes=1`。
- **结论**：离线代码层只读保护成立；真实 CPU1 行为需 owner 硬件授权后采集实机日志，本轮暂缓实机验证。未改硬件/安全/Flash。

### 3.2 连接期 halt / Reset cause 21 归因、是否无扰

- 证据字段：`haltedDuringConnect/haltedPc/resetCause` 仅表示“在连接窗口日志中观测到”，不是归因；`haltObserved` 区分窗口后观测。
- S1/S2 记录 `Reset cause (21) - (USB UART reset)` 与 CPU0 halted；现有证据不能区分是 OpenOCD attach 触发还是前序 USB 复位/上电遗留；本适配器不执行主动 reset/halt 于 open 阶段（open 只读）。
- **结论**：归因未证明，**不承诺无扰**；需 Phase B 在 owner 硬件授权下同步抓 USB/电源/OpenOCD 原始日志与时间戳，才能判断是否干扰。本轮未接硬件。

### 3.3 完整 OpenOCD/run/close 原始日志出口

- 现有持久化：`host/host-audit.js` 写 `host-audit.json` 环形 2000 条，白名单字段；调试服务 32 处 `recordAudit` 仅写 reference（operationId/sessionId/deviceId/action/阶段/结果等），无 stdout/stderr、无快照正文。
- 适配器 `output()`（:492）/`diagnostics()`（:503）只在内存保留有界尾；`debug-tool-service.js` 与 `host-server.js` 均无引用；MCP 无任何 action 返回原始日志。
- Phase B 脚本 `run-s3-phase-b.mjs:1107` 与 `run-d4-e2e.mjs:374` 读取 `openValue.runtime.logTail`，但当前服务 `runtime` 只有 `pid/tclPort/source`（`host/debug-tool-service.js:2028-2032`），故实跑该脚本时 `openocd-log-tail.txt` 会为空——这是既有缺口。
- 预算：MCP `TOOLS` 12,287 / 12,288 B（余 1 B），**不能**为新增 action/字段改工具描述面；响应值新增字段不占 TOOLS 预算，但原始日志可能含宿主路径（OpenOCD 搜索路径/可执行路径），直接塞默认 MCP 载荷违反“不泄漏宿主路径”。
- **结论：暂缓**。最小计划：① 在 `SKYLIGHT_HOME` 下增加调试日志文件 sink（如 `debug-logs/<sessionId>.log`，有界轮转、路径脱敏、只读查询/导出走既有 `debug_session state` 显式 `includeLogTail` 或独立工具需先腾出预算）；② 增加“宿主路径脱敏 + 大小上限 + 关闭后保留/清理策略”测试；③ 更新 Phase B 脚本消费真实 `logTail`。需 owner 确认日志落盘/脱敏策略（不新增权限）。本轮未改 MCP 面与审计字段，未放宽预算。

### 3.4 窗口 stale / 52 字符截断 / Host 硬崩孤儿

- **stale**：`host/device-observation.js` 各轴 TTL（interface 30s、probe 10s、target/cpu/occupancy 5s、firmware 60s）；过期返回 `unknown(stale)` 并保留 `lastObservation`；`host/device-actions.js:460-461` 携带 `stale/staleReason`。Host 不伪造新值。
- **52ch 截断**：当前 Electron UI 无 `maxWidth:52ch`；`client-src/model/device-status-model.js:183` 为 512 字符单行截断；Rune 前端 `.rs` 未检索到 52ch。设备摘要栏已在 Rune/Electron 移除（见 `deliverables/U-移除设备摘要栏-报告.md`、`deliverables/rune-prototype/REPORT-设备摘要栏移除.md`）。结论：52ch 是旧版摘要栏展示策略遗留描述，不是 Host 行为；现前端显示策略为 512 字符截断 + stale 标签，无需改 Host。
- **Host 硬崩孤儿**：正常 `dispose()` 会关闭调试会话/适配器；N4 Job 在适配器 `close/forceKill` 路径显式 `TerminateJobObject` 已测。但 Host 进程被强杀时，仅靠 `KILL_ON_JOB_CLOSE` 的自动回收**未证明**（本机 spike 中单独 `CloseHandle(job)` 未确认回收脱离孙进程），所以不宣称“Host 硬崩无孤儿”。暂缓：需独立 supervisor/启动对账（例如 Host 启动时按记录的 pid/job 信息清理上次残留）与实机/强杀测试，属进程模型变更，需专项授权。
- 本轮未改前端与 Host 进程生命周期。

### 3.5 receiver 镜像外部写入，哈希未校验

- 当前 main 的调试链路（五工具）**没有** flash/load/write 镜像动作；适配器命令仅 open/state/capture/live-read/halt/resume/step/reset/bp/wp/breakpoint/watchpoint，因此 debug 接收路径本身不存在镜像写入与哈希校验。
- `serial_flash`（`host/flash-tool.js`）：`plan` 对本地文件计算 `sha256`（:469）并回传 `sha256/hash/firmwareHash`；默认 `verify:true` 让 esptool 校验写后 flash，`verify:false` 传 `--no-verify`；有 `expectedChip`。**main 没有 `expectedSha256`**；`expectedSha256` 仅在未合入分支 `device-lifecycle-stage2`/`stage3`（`4e1b10c`/`361b647`，`git merge-base --is-ancestor 4e1b10c main` 不成立）。
- `host/debug-elf.js:141` 仅对本地 ELF 算 sha256；服务置 `elf.match={verified:false, basis:'... device firmware build-id/ELF was not read from the target'}`；`firmwareFingerprintOf` 依赖 `evidence.firmware`，open 不写该字段 → 设备固件指纹为 null。
- S1/S2 已记录：owner 外部写入 receiver 镜像，设备镜像哈希未校验，RS receiver ELF 与 owner 镜像的匹配未校验。
- **结论**：当前 main debug 链路无法验证外部写入镜像的哈希；本轮不改 Flash/安全语义。后续需：① 目标侧读取镜像/build-id（需硬件授权与 bootloader/协议约定）或由 owner 在写入时提供可验证摘要；② 如需 `expectedSha256`，须合入或单独评审 stage2/3 的 Flash 加强，属 Flash 安全面变更，需明确授权。

---

## 4. 验证记录（真实全量数字）

### 4.1 基点与工作树

- `git rev-parse HEAD` = `git rev-parse main` = `git merge-base main HEAD` = `267bbcc1748f9fe27ce81536770b240aa366fe40`（开工时与交付前一致）。
- 交付前 `git status --short` 干净（仅报告提交前出现本报告文件）。

### 4.2 结构守卫与 MCP 预算

| 项 | 结果 |
|---|---|
| `test/architecture.test.mjs` | 31/31 pass |
| `test/encoding.test.mjs` | 6/6 pass |
| 守卫合计 | **37/37 pass**（0 fail / 0 skip） |
| `test/architecture-guard-mutations.test.mjs` + `test/mcp-face.test.mjs` | 61/61 pass（与架构/编码合计 98/98） |
| MCP `TOOLS` 预算（`node scripts/debug-five/budget.mjs`） | **tools=17 bytes=12287 limit=12288 margin=1 baseline=11791 delta=+496**；最长描述 `debug_experiment:406`；**未改 `host/mcp-face.js`，未新增工具名，未放宽守卫** |

### 4.3 Debug 定向回归（Windows Node，`--test-isolation=none`）

- 命令：`node --test --test-isolation=none test/debug-*.test.mjs test/v13-readonly-observation.test.mjs`
- 结果：**tests 163 / pass 163 / fail 0 / skipped 0 / duration 88,648 ms**。
- 分文件：`test/debug-openocd-adapter.test.mjs` 21/21（新增 R1×3、R3×2、N4×2，其中 2 条 win32 专测）；`test/debug-service.test.mjs` 13/13（新增 N1）；`test/debug-item117-followup.test.mjs` 8/8（R1 服务层×2、R3 六轴、N5×3、CPU1 只读、N6 监听断言）；其余既有 debug 文件全部通过。
- WSL Node 专项：`test/debug-service.test.mjs` N1 用例通过（连同该文件 13/13）；Windows Node 同一文件 13/13。

### 4.4 全量 `npm test`（Windows Node，与 main 基线对比）

- 命令：`npm test`（即 `node --test --test-isolation=none "test/*.test.mjs"`）。
- 本轮（含改动）**全量完成**结果：**tests 2092 / pass 2082 / fail 4 / cancelled 0 / skipped 6 / duration 302,339 ms**。
- 当前 main（`267bbcc`）Windows 基线（同命令全量）：**tests 2076 / pass 2064 / fail 6 / skipped 6**。
  - 差值：+16 条（=本轮新增 7 适配器 + 1 服务 + 8 followup）；pass +18，fail -2；无新增红。
- 本轮 4 条失败全部是 main 基线已有失败：
  1. `composition: every registered action reaches a real dependency (no *-unavailable)`
  2. `proxy: mcp/proxy.mjs 冷启动拉起真主机，17 个工具、serial_status 报 host.running:true`
  3. `serial_session open forwards presence options and permits an intermittent open without portPath`
  4. `icon.svg is a small, well-formed SVG asset`
  - 基线另外 2 条（`migration: four ssh documents rewrite io-workbench-default`、`real Electron: 目标已被 Electron 预建成纯缓存空壳时仍迁移旧 userData`）本轮通过；均为既有环境/资产相关波动，未新增失败。
- 参考：当前 main WSL 基线曾录得 tests 2076 / pass 2057 / fail 9 / skipped 10（401s，另含 ensure-electron×4、composition×3、serial_session×1、icon.svg×1 等环境差异）；本轮改动后的**全量**运行在 Windows Node 上完成并如上对比，WSL 侧仅定向验证 N1/debug-service，未把 WSL 基线数字当作本轮全量结果。
- 全量日志中无任何 `debug-*`/`v13-readonly` 用例失败。

### 4.5 其它行为核对

- N4 对照证明：未挂 Job 的脱离孙进程在父退出后确实存活（否则测试会失败）；挂 Job 的适配器 `close/enforce` 后孤儿 pid 死亡、`jobHandleOpen:false`。
- N5 取消不产生孤儿请求：abort 后 `inFlightSessionCommands=0`、`pending=0`、`timers=0`、`sessions=0`。
- R1 服务层：open 失败后 `stats().sessions=0`、`devices.list` 空、adapter processes=0、无残留 pid/端点。

---

## 5. 未测 / 硬件边界

- **全部真实 OpenOCD、真实串口、真实 ESP32-S3 目标板、G030、真实接收镜像/Flash 写入均未触碰**。
- 未验证真实 OpenOCD 的日志文本/时序（B2/R2/R3）、CPU1 实际 `Unexpected OCD_ID=0` 行为、Reset cause 21 归因、真实监听地址（N6 Phase B）、Host 进程硬杀后孤儿回收、设备镜像哈希。
- N4 的 Job Object 只在 Windows 本机验证；POSIX 仍走进程组 kill。Host 硬崩溃下 `KILL_ON_JOB_CLOSE` 自动清理未证明，不可当已修。
- 未改 `host/mcp-face.js`、未改审计字段、未改 Flash/驱动/安全语义、未改前端/Rune。

---

## 6. 清理与残留检查

- 临时目录/夹具缓存：本轮测试使用 `mkdtemp` 隔离 home，由 `after` 清理；定向/全量跑完后检查 `%TEMP%\skylight-item117-*`、`/tmp/skylight-item117-*` 均为 0；测试夹具进程全部退出。
- 仓库内临时文件：清理了一个误生成的空文件 `{}`；`git status` 无未跟踪测试残留（仅本报告与已提交代码）。
- 残留进程：交付前按命令行检索 `debug-fake-openocd`、`orphan grandchild`、`skylight-item117`、`debug-followup-117`，**本工作区无残留假 OpenOCD/孙进程**。观察到一个 PID 37665 的 `rune-recon/test/fixtures/debug-fake-openocd.mjs` 进程（启动于 2026-12-21，属于另一工作区），按约束**未触碰、未杀**。
- 已删除本轮的 `/tmp/job-spike.mjs` 与临时测试日志（如需复核数字见本报告 §4）。

---

## 7. 提交清单

1. `4bc5721` — host 实现：`host/debug-gate.js`、`host/debug-openocd-adapter.js`、`host/debug-tool-service.js`、新增 `host/debug-process-tree.js`。
2. `9070600` — 测试：`test/debug-openocd-adapter.test.mjs`、`test/debug-service.test.mjs`、`test/fixtures/debug-fake-openocd.mjs`、新增 `test/debug-item117-followup.test.mjs`。
3. 本报告 `deliverables/U-调试专项-item117后续-报告.md`。

未 push、未 merge、未改 main 工作区与 `vendace`。
