# U-调试专项-五工具-契约与第一阶段

- 日期：2026-12-18
- 分支：`yanen-bohoon/debug-product`
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`
- 结论：**第一阶段可交付，独立评审后再进入实机与 trace/experiment 单元**。12 KB 预算守住（12,193 / 12,288 B，余量 95 B）；A1/A8 全绿；全量测试 1941 总 / 1924 过 / 7 红 / 10 跳过，7 红为既有环境基线（`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1）。
- 未 push、未合 main、未打包/安装/接板；`deliverables/evidence/debug-s3-demo-2/` 保留未动。

## 1. v2.0 来源与契约入口

- 来源：`deliverables/design-input/明窗-Debug五工具实施规格-v2.0.md`（2026-12-18，嵌入式专家）。
- 原文 sha256：`b53ea8777380e928c5f3eff4bd7df168852e4d7d52d560f409b44f6ed85c6aca`。
- 仓库入口：`specs/debug-five-tools-contract.md`，第 1–7 节与来源逐字相同；附录 A 是实现约定、字段映射、差异矩阵、预算与后续拆单。
- 五个公开工具：`debug_session`、`debug_inspect`、`debug_control`、`debug_trace`、`debug_experiment`；各自独立动作 `debug.session/inspect/control/trace/experiment`，没有第六个万能 `debug`。

## 2. 对照现有 D4 的差异矩阵（四项重点）

| # | 主题 | 现有 D4 | v2.0 本期实现 | 证据 |
|---|---|---|---|---|
| 1 | 恢复归属 | `probe` 无条件 `halt → 读 pc/ps/a1 → resume`，不记录原状态/归属；恢复失败只置内部 `targetStateUnknown`。 | 预检原状态；只在确认 running 且允许干预时 halt；只恢复本次暂停且仍属同一 stop 的核；恢复后读回；逐核 `before/after/haltedByUs`；采集成功与恢复成功分开记录；恢复未确认时顶层 `restore_failed`，仍返回 `snapshotId`。原来已停只读；原状态未知拒绝自动暂停。close 不无条件 resume；手动暂停默认保留。 | `host/debug-openocd-adapter.js` `captureImpl`；`host/debug-tool-service.js` `captureNow/actionClose`；`test/debug-five-tools.test.mjs` capture/restore/手动暂停用例。 |
| 2 | 禁止历史快照补读 | 无快照；每次 `run` 读当前寄存器。 | `snapshotId` 不可变，只由同一 capture 生成；`debug_inspect.read` 按 snapshot 解析；缺项逐项 `not_captured` + 建议；过期 `expired`；历史读不发硬件命令（测试用适配器请求计数断言 0 次）；实时读只对已验证已停核，运行核 `needs_halt`，不隐式 pause/reset/connect。 | `takeSnapshot/snapshotProblem/readSnapshotItem/actionInspectRead`；A3 方向的负例在 `debug-five-tools.test.mjs`。 |
| 3 | 真实 trace 来源与丢失 | 无 trace；只有 Host 日志/进度摘要。 | 只接 `serial_event`（既有串口会话 RX 事件）；有界环形缓冲、独立游标、严格晚于游标读取、覆盖/过滤/源丢失区分；一个来源一个生产者；Host 日志不冒充硬件跟踪；RTT/SWO/采样模式未验证前明确 `unsupported`。 | `actionTrace` + `traceRingAppend`；测试覆盖 10 事件容量 8 → 保留 8、覆盖 2、gap 1–2、双次 stop 幂等。 |
| 4 | experiment 样本有效性与取消清理 | 无实验。 | plan 规范化、指纹、有效期、触发源、缺失条件；拒绝任意脚本/递归/未授权 capture；纯计算：6 事件 5 间隔，0/1000/2000/4500/5500/6500 → 均值 1300ms、仅第 3 个 2500ms 异常；序号/时间缺口无效；无样本不通过；超时保留样本；取消后不再开下一轮。真实运行器本期明确 `unsupported`。 | `host/debug-experiment-math.js`；`test/debug-five-tools.test.mjs` A6 数学用例；`actionExperimentPlan`。 |

其余差异：入口/授权/错误码/默认关闭/预算/关闭语义见 `specs/debug-five-tools-contract.md` 附录 A.4。

## 3. 契约、权限、错误与示例

### 3.1 公共执行路径

- `/mcp` 的五个工具调用与 `/rpc` 的五个 `debug.*` 动作都进入 `host/debug-tool-service.js`；选路只决定登记表，令牌、参数、作用域、身份、操作登记、取消/期限、信封仍由 `host/actions.js` 的同一个 `runRequest` 执行。
- 一个 Host 同时只允许一个调试会话；`DebugSession` 保证一条底层控制命令在途；`state` 缓存默认不碰硬件，`refresh:true` 才显式刷新；历史快照读不占探针。
- `requestId` 幂等：同项目同号同参数回原结果，参数不同 `request_conflict`；有副作用的动作必须带 `requestId`。
- 默认关闭：只有既有 D4 三道门（`SKYLIGHT_DEBUG_OPENOCD=1`、隔离 `SKYLIGHT_HOME`、显式 `SKYLIGHT_OPENOCD_PATH`）同时满足才构造适配器；关闭时 `open` 返回 `unsupported`，`probes` 只做只读系统枚举。
- 生产组合根在五工具启用时关闭 D4 旧壳入口，避免同一探针两个 OpenOCD 进程；D4 代码与测试保留作回归基线。

### 3.2 权限

- 沿用既有令牌/作用域/身份：项目级 MCP 令牌必须带匹配 `project`；root/global 令牌（壳/CLI）可显式指定项目。
- `grantRef` 只做 v2.0 要求的动作级/有效期绑定：`SKYLIGHT_DEBUG_GRANTS` 配置 `{id, projectKey, deviceId, actions, expiresAt}`。
- capture 未带 grant 时只允许会话发起者（`actor`）；reset/step/断点/观察点必须独立 grant；实验夹带 capture/snapshot 必须有覆盖 capture 的 grant。
- 没有第二套令牌、第二个人机门或第二个授权点。

### 3.3 错误

`invalid_argument / unsupported / permission_denied / request_conflict / busy / stale_session / stale_stop / needs_halt / unsafe_read / not_captured / expired / timeout / disconnected / state_unknown / restore_failed / cancelled`。

每个错误带 `stage`、`executed`、`retryable`、`reference`、`next`；部分读成功保留逐项结果；恢复失败在顶层 `restore_failed`。

### 3.4 示例

```json
{"project":"demo","action":"open","deviceRef":"esp32s3:CC:68:C7:8D:B4:0C","probeRef":"openocd","profileRef":"esp32s3","requestId":"q1"}
```

```json
{"project":"demo","action":"capture","sessionId":"dbg-1","generation":1,"runId":"run-1","requestId":"q7","core":0,"include":[{"kind":"registers","names":["pc","ps","a1"]},{"kind":"stack","depth":8}],"resume":"if_running","grantRef":"g1"}
```

```json
{"project":"demo","action":"read","snapshotId":"snap-1","items":[{"kind":"registers","core":0,"names":["pc","ps","a1"]},{"kind":"variable","name":"rx_count","frame":0}]}
```

```json
{"project":"demo","action":"start","sessionId":"dbg-1","generation":1,"requestId":"q8","source":"serial_event","streamRef":"serial-1","filter":{"contains":"RX ready"},"durationMs":30000,"maxEvents":128}
```

```json
{"project":"demo","action":"plan","sessionId":"dbg-1","generation":1,"trigger":{"source":"serial_event","streamRef":"serial-1","contains":"RX ready"},"collect":[{"kind":"event_interval_ms"}],"compare":{"metric":"event_interval_ms","op":"gt","threshold":2000},"repeat":5,"timeoutMs":30000,"onGap":"invalidate"}
```

## 4. 12 KB 测量

口径：与既有守卫一致，`JSON.stringify(TOOLS)` 的 UTF-8 字节；脚本 `scripts/debug-five/budget.mjs`。

| 项 | 值 |
|---|---|
| 本期前 12 工具基线 | 11,791 B（既有记录） |
| 本期 17 工具压缩后 | **12,193 B** |
| 上限 | 12,288 B |
| 余量 | **95 B** |
| 相对基线 | +402 B |
| 单条最长 | `debug_experiment` 684 字符；既有最长 `serial_flash` 453 |
| 手段 | 参数级 `description` 导出前统一剥掉；工具描述压缩；长示例/动态能力放 `docs/MCP-TOOLS.md` 与 `debug_session.capabilities` |

逐工具字节见 `deliverables/evidence/debug-five/budget.txt`。余量只有 95 B，后续任何新增字段都要先压缩或单独评审预算，不私改 12,288。

## 5. A1/A8 结果

复跑：`npm run test:debug-five`（或 `node --test --test-isolation=none test/debug-five-tools.test.mjs`）。证据：`deliverables/evidence/debug-five/a1-a8-tests.txt`。

- **A1 通过**：`tools/list` 17 个工具，五个 debug 独立入口；既有 12 个工具映射不变；无第六个万能 debug；五个 debug 动作不占 41 个公开动作；禁用时 `probes` 只读枚举、`open` 回 `unsupported`、不构造适配器/进程/计时器。
- **A8 通过**：无权限 reset、实验夹带未授权 capture、错误核（core 1/9）、过期计划、陈旧 stopId 在触碰硬件前失败；适配器请求计数证明未提前发命令；审计行记录 `blocked`、`permission_denied`、`reason=grant-required/capture-not-authorized`。
- **第一阶段路径通过**：open → state → capture（寄存器/内存/栈）→ inspect（snapshot 历史读，缺变量 `not_captured`，硬件请求计数为 0）→ close（幂等、资源归零）。
- **恢复失败通过**：resume 挂起 → 顶层 `restore_failed`、`capture:complete`、`after:unknown`、保留 `snapshotId`；close 不宣布 idle。
- **手动暂停通过**：halt 后 close 不被无条件恢复，`cleanup.manualPause=left_halted_manual`，`finalCores[0].state=halted`。
- **原状态未知通过**：`state-unknown` 注入下 capture 返回 `state_unknown`，不发 halt。
- **幂等通过**：同 `requestId` 重试返回原 sessionId，不建第二个进程；不同参数 `request_conflict`。
- **trace 通过**：真实 serial_event 订阅、容量 8 覆盖 2、gap 1–2、过滤（非匹配行不进入事件）、stop 幂等、RTT 明确 `unsupported`。
- **A6 数学通过**：6 事件 5 间隔、均值 1300ms、仅第 3 个 2500ms 异常；时间缺口无效；无样本不通过。

## 6. 已完成 / 未实现 / 未验边界

**已完成并测试**

- 五工具 MCP 面/动作/参数 schema/返回信封；12 KB 预算守卫。
- `debug_session`：probes/open/state/capabilities/close；四维能力；close 逐项清理与最终核状态。
- `debug_control.capture`：v2.0 §4.2 序列、snapshotId、before/after、暂停时长、恢复结果、restore_failed。
- `debug_control.halt/resume`：CPU0 手动暂停/恢复；手动暂停 close 策略。
- `debug_inspect.read`：历史快照不补读、not_captured、expired、live read needs_halt。
- `debug_trace`：serial_event 真实来源、有界环形缓冲、游标/缺口/覆盖/过滤、stop 幂等。
- `debug_experiment`：plan/指纹/有效期/授权/取消 + 样本有效性纯计算。
- A1/A8 可复跑测试；审计词汇扩展；资源归零断言。

**明确未实现（返回 `unsupported`，不产生假数据）**

- `debug_control.reset/step/breakpoint_*/watchpoint_*`：授权检查通过后 `not-implemented`，不写 Flash/内存。
- `debug_trace` 的 RTT/SWO/采样模式：按板卡/固件能力未验证，明确拒绝。
- `debug_experiment.start` 真实运行器：计划/授权/有效期校验后 `experiment-runtime-not-implemented`。
- 符号化/ELF 匹配、任务/帧变量：`not_captured` 并建议下次采集。

**未验**

- 真实 S3/OpenOCD：本单元只用假 OpenOCD 进程 + 合成数据；`target-state`/`read-memory` 的真实 Tcl 命令映射需在后续实机单元重跑 A2–A7。D4 的 S3 证据只作回归基线。
- CPU1：S3 首验只证明 CPU0 可达；所有响应保持 `dualCoreClaim:false`，CPU1 状态 `unknown`。
- `probes` 的 USB 复合设备父/功能端点关联未实现：当前只做只读 serialport 枚举，并在响应 `limitations` 标注 HID/CMSIS-DAP 可能不可见；A2 实机单元补齐。
- 跨时钟/微秒因果：trace 只给主机到达时间；experiment 结果标注 `host-observed`，不推断设备微秒因果。

## 7. 资源与清理

- 关闭后会话/trace/计时器归零、适配器进程 0（测试断言）；`dispose()` 停止 trace、取消计划、关闭会话与适配器。
- 没有常驻扫描、隐藏面板、第二套日志、DOM 或调试卡；`probes` 只在调用时枚举，关闭时无后台进程/计时器。
- trace 环形缓冲上限 `maxEvents`（≤4096）；snapshot 最多 16 个、TTL 10 分钟；实验计划 TTL 5 分钟；请求缓存 64 条。
- 窗口同源：`debugTools.feedbackFor()` 接入既有 `devices.state.recent.feedback`（`host/device-actions.js` 的既有循环），显示 operation id/动作/阶段/会话；未新增调试卡/DOM/常驻轮询。
- 关闭窗口不改变设备执行状态；本单元未新增窗口入口。

## 8. 外部语义差异/决策（评审前先报）

1. **五个 debug 动作不在既有 41 个公开动作表内**：独立 `DEBUG_ACTION_LIST`，经 `dispatchDebug()` 可达；`/rpc` 会接受这五个动作名。若评审视 `/rpc` 只接受 41 个动作名为冻结契约，这是一处新增；替代方案是只接 `/mcp` 与壳内部调用。
2. **grantRef 配置方式**：v2.0 未给签发者；本期用 `SKYLIGHT_DEBUG_GRANTS` 配置，未带 grant 的 capture 允许会话发起者；若要求 capture 每次 grant，需要新增签发/配置入口。
3. **错误码集合**：v2.0 §2 的“建议错误码”未列 `request_conflict`（§2.4 点名）与 `cancelled`；本期均纳入。
4. **trace/experiment 本期边界**：trace 只接 `serial_event`；experiment 只做 plan/校验/纯计算；最终五项可用路径需后续单元补齐真实 trace 丢失核算与 experiment 运行器。
5. **生产组合根互斥**：五工具启用时关闭 D4 旧壳入口，避免第二个 OpenOCD 进程；若要求同时保留，需要跨服务探针锁。
6. **`onClose` 字段名**：v2.0 只要求“会话预先约定的策略”；本期 `leave`（默认）/`resume_if_host_paused`。

## 9. 后续拆单建议

1. **A2–A4 实机单元**：真实 S3/OpenOCD 跑 open/state/capture/inspect/close；核对 `target-state`/`read-memory` 命令映射、暂停预算、恢复失败注入、CPU1 unknown。
2. **trace 单元**：真实 serial_event 记录、源丢失核算、RTT/SWO 能力探测；A5 覆盖/双读者/停后回读。
3. **experiment 单元**：真实事件触发、样本窗口、超时/取消清理、跨运行比较；A6 实机原始序号与异常引用。
4. **授权/审计单元**：grant 签发/配置/过期清理；A8 扩展到断点/观察点；审计字段复核。
5. **A7 资源/UI 单元**：窗口/MCP/归档同源摘要；关闭后 60 秒资源与句柄复查；12 KB 余量重新测量。

## 10. 提交与证据

- HEAD：本文件所在提交（实现、契约、测试与证据同一条提交；分支 `yanen-bohoon/debug-product`）。具体哈希见 `git log -1 --oneline` 与最终汇报。
- 证据目录：`deliverables/evidence/debug-five/`
  - `budget.txt` / `budget.json`：逐工具字节与总预算。
  - `a1-a8-tests.txt`：A1/A8 + 第一阶段 + trace + A6 数学可复跑结果。
  - `full-test-summary.txt`：全量测试计数与 7 红名单。
  - `git-diff-stat.txt`：本单元改动文件与行数。
- WIP 保留：`deliverables/evidence/debug-s3-demo-2/` 未删除、未改动。
- 不打包/安装/接板/合 main；独立评审后进入后续单元。
