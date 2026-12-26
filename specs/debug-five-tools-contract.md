# 明窗 Debug 五工具实施规格 v2.0

2026-12-18 · 嵌入式专家 → 刘照鑫及开发、评审、验收人员

用户已决定本期交付五个独立 MCP 工具。本稿替换 v1.0 的单入口规划，沿用 v1.1 的实机证据、资源预算与授权边界。以下为设计要求，示例均为合成数据，不代表已实现或实测。请将本稿和逐条对应的实现约定放入仓库，入口为 `specs/debug-five-tools-contract.md`，将验收场景固化为可复跑测试。

## 1. 先确定哪些行为必须一致

一次调用表达一个调试意图。Agent 选择设备、想验证的条件和采集内容。Host 负责时序、权限、资源、恢复和证据。窗口展示同一份事实，关闭窗口不改变设备执行状态。禁止让模型在暂停和恢复之间负责计时。

| 工具 | 对外动作 | 本期验收最少要跑通的真实路径 |
|---|---|---|
| `debug_session` | probes、open、state、capabilities、close | 被动发现、显式连接、逐核状态、释放与复查 |
| `debug_inspect` | read | 批量读取已采集的寄存器和按引用复查历史快照，按支持范围读取已停目标 |
| `debug_control` | plan、capture、halt、resume、reset、step、breakpoint_set/remove、watchpoint_set/remove | S3 CPU0 受控采集、恢复、读回与失败处理 |
| `debug_trace` | start、status、read、stop | 记录真实事件、增量读取、停止后回读、丢失核算 |
| `debug_experiment` | plan、start、status、result、cancel | 真实条件触发、重复采集、比较、异常引用、超时及取消清理 |

表中最后一栏是最低实机证据。其余动作逐一列出后端实现、测试、适用条件和缺口，未实现的项保留未完成标记。仅有 schema、模拟输出、固定返回 unsupported 均不能算工具交付。控制动作不能借其他四个入口绕过授权。RAM 装载、改写内存、烧录和任意 GDB/Tcl/Shell 指令不加入这五个入口。原有烧录与串口能力继续复用。

**必须保持** 五个公开名称、影响范围、快照含义、失败语义和验收行为。**可自行调整** 内部类名、技术栈、既有字段映射、队列实现和存储格式。下列字段为推荐线协议，优先复用已有契约，在仓库列出映射。任何对外行为差异在评审前写清场景、后果和替代方案。不得以节省描述字节为由改成万能命令字符串。

## 2. 共享执行路径

1. MCP、窗口和 CLI 进入同一 Host 服务。校验工具和动作组合、类型、上下限、主体、项目、目标、能力和授权。身份由可信连接提供，输入中自称已批准无效。默认关闭真实调试。授权绑定项目、设备、动作、影响、范围及有效期。只传受控资源引用，禁止任意路径和原生命令。
2. 按物理探针和目标共享锁。一个会话同时只执行一条底层控制命令。实时读与控制在同一调度器排队或返回 `busy`。历史读取不占探针。采样在控制期间让路，记录缺口。已有独占烧录、外部调试器或不兼容串口占用时给出冲突对象，不能抢占。不要为五个工具各开进程。
3. `open` 产生 `sessionId` 和 `generation`。每次重连更换代次。复位、重新运行或固件变化须使旧现场失效，区分 `runId` 与每次停止的 `stopId`。控制在真正执行前复核会话、代次、预期运行和必要的停止编号。不得对迟到命令自动改绑。断线不能凭 COM 号认回原设备。
4. 有副作用的请求附 `requestId`。同主体同范围同号同参数返回原操作及进度，参数不同报 `request_conflict`。在途、超时、进程重启后不确定的动作先对账，禁止自动重放。已知完成、明确失败、部分完成和结果未知必须可区分。
5. 快操作直接返回。长操作登记后返回 `operationId` 和 `traceId` 或 `experimentId`，用 status/result 或原有事件流复查。取消请求不等于清理完成。关闭会话先停止新任务、取消等待和采集、完成必要恢复、移除自有断点、释放订阅与专属进程并核验。释放失败显示占用或未知，保留修复路径。
6. 返回摘要包含 `operationId`、适用的会话/代次/运行编号、`source`、观测时间、各核状态、完整性、错误和证据引用。日志及详情走游标。区分 `simulated`、真实适配器和历史回放，保留原始来源。符号结果附固件与 ELF 匹配依据。无法证明匹配时只给原始地址或明确标为未验证。

建议错误码为 `invalid_argument / unsupported / permission_denied / busy / stale_session / stale_stop / needs_halt / unsafe_read / not_captured / expired / timeout / disconnected / state_unknown / restore_failed`。每个错误提供发生阶段、是否可能已执行、可复查引用和安全下一步。工具执行错误放入 MCP 错误结果，部分读成功保留逐项结果。恢复失败必须在顶层可见。

## 3. debug_session 负责选择、绑定和归还设备

- `probes` 只读取系统枚举，给候选引用、传输类型、占用和识别依据，不启动 OpenOCD、不打开串口。USB 复合设备按父设备关联功能端点。找不到 ST-Link 时给出未枚举，不能顺手连接 S3。
- `capabilities` 可在连接前查配置支持范围，连接后给实测可用子集。按核、动作、来源给出 `available / requires_halt / requires_approval / unsupported / unknown` 及原因、读区、断点余量、采样限制。区分硬件支持、驱动实现、实机验证、当前可调用四个维度。
- `open` 指定 `deviceRef, probeRef, profileRef, requestId`，必要时附 `grantRef, elfRef`。锁内核对身份、工具包及脚本版本、运行影响和授权。连接有可能暂停或复位时先告知并按范围检查。意外复位或停止要保留现场，无法判定原状态时不得擅自恢复。监听端口显式禁用或仅本机受控访问并实测，端口 0 不代表禁用。
- `state` 默认读缓存，返回 `observedAt, stale, reason`。主动刷新需显式请求并核实读路径，不隐式重连。分别显示探针、链路、目标身份、每核运行状态和资源占用。S3 首验只证明 CPU0 可达，CPU1 examination 失败应为 unknown。窗口和 MCP 都不能把 CPU0 running 汇总成双核运行。
- `close` 幂等，返回逐项清理结果、最终已知核状态及观测时间。若由用户手动暂停，按会话预先约定的策略处理，不能将关闭等同于无条件 resume。不得关闭其他主体持有的串口或删除历史。

## 4. debug_inspect 负责取证，debug_control 负责改变执行状态

### 4.1 批量读取

`read` 选择 `snapshotId` 或 `sessionId + generation` 二者之一，提供有界 `items[]`。支持寄存器名、内存段、栈深度、任务、指定帧变量、故障寄存器等类型。地址使用十六进制字符串，字节数和深度有上限，返回字节序和有效长度。禁止执行表达式或函数调用。符号化和栈展开尽量放到恢复后，在本地利用已采数据完成。

```json
{"action":"read","snapshotId":"snap-7","items":[{"kind":"registers","core":0,"names":["pc","ps","a1"]},{"kind":"variable","name":"rx_count","frame":0}]}
```

快照只允许在同一证据中解析。若缺变量依赖的内存，返回该项 `not_captured` 和建议下次采集的内容，不得访问当前硬件补齐。已过期返回 `expired`。实时读默认只在确认已停的核执行，运行读须有已验证的能力。内存范围、跨区、对齐、溢出及副作用逐项检查，禁读清零寄存器、FIFO 弹出地址和未知 MMIO。读取前后校验停止编号，状态变化则拒绝声称一致。CPU 停止期间 DMA 或另一核可能继续写，标注一致性范围。

### 4.2 一次性现场采集

```json
{"action":"capture","sessionId":"s1","generation":3,"runId":"r2","requestId":"q7","core":0,"include":[{"kind":"registers","names":["pc","ps","a1"]},{"kind":"stack","depth":8}],"resume":"if_running","grantRef":"g1"}
```

Host 在一条本地操作内按下列次序执行。

1. 预检所有必要能力、跨核影响、授权和暂停预算。必需项无法取得时在暂停前拒绝，可选项记缺失。根据实测配置限制读量，单独约束调用截止时间和暂停耗时。没有可靠上限的后端不得宣称硬实时保证。
2. 锁内记录各受影响核的原状态。仅在确认运行且允许干预时发 halt。原来已停则只读。原状态未知或无法限定影响范围时拒绝自动暂停。确认停止原因及归属，遇到并发断点、故障、复位时保留现场。
3. 优先取 PC、栈指针、必要寄存器和有限原始栈，再取可选内容。预算将尽立即结束采集并进入恢复。禁止等待 AI、窗口渲染、磁盘归档和符号下载。
4. 在清理路径中只恢复本次确实暂停、仍属于同一次停止且原本运行的核。取消、读失败、客户端断开也执行清理。恢复后读回。链路中断或回读失败标记 `unknown`，保留告警并禁止自动复位或盲重试。Host 崩溃后根据操作记录对账，不承诺一定恢复。
5. 返回不可变 `snapshotId`、逐核 `before/after`、停止原因、采集完整性、缺失项、暂停时长及测量依据、恢复结果。记录采集是否成功与恢复是否成功两个独立事实。

例如采集成功但无法确认恢复时，返回形如以下的错误结果。

```json
{"operationId":"op7","status":"failed","snapshotId":"snap-7","capture":"complete","core":0,"before":"running","after":"unknown","restore":"unverified","error":{"code":"restore_failed","stage":"verify_resume","retryable":false}}
```

### 4.3 其他执行控制

`plan` 只计算影响、所需能力和权限，不触碰硬件，计划号不能替代授权。`halt/resume/step` 明确核及预期状态，step 区分指令与源码级，缺符号不能静默降级。`reset` 需独立授权并明确复位类型、预计停留状态和重绑定证据。断点和观察点返回带所有者的句柄、地址、宽度、访问类型及硬件槽占用，按句柄移除。资源不足时明确失败，不自动修改 Flash。命中后生成带 `stopId` 的事件。手动暂停和自动 capture 分开处理。

## 5. debug_trace 负责连续观测

`start` 指定会话、代次、来源、筛选、时长及容量上限，采样模式另给间隔。优先复用现有串口订阅、真实调试事件流或已核实的安全运行读。实际返回 `traceId`、有效来源、时钟域、时间精度、数据率和限制。SWO、RTT 等须按板卡和固件能力声明。请求的来源不可用时明确拒绝，禁止拿 Host 日志冒充硬件指令跟踪，禁止循环 halt/resume 实现持续采样。

```json
{"action":"start","sessionId":"s1","generation":3,"requestId":"q8","source":"serial_event","streamRef":"rx","filter":{"contains":"RX ready"},"durationMs":30000,"maxEvents":128}
```

- 每个来源一个生产者，多个读者各有游标。事件带序号、来源、运行代次、主机单调时间、可选设备时间及证据引用。跨时钟缺同步依据时不推断精确先后顺序。
- 有界环形缓冲，慢读者不能阻塞生产者。`read(traceId, after, limit)` 返回严格晚于游标的记录、下一游标、保留范围及缺口。重复读取同一区间应可去重。区分源丢失、缓冲覆盖、过滤和暂停采样，无法测得的源丢失写 unknown。
- `status` 给出生产、保留、丢失、停止原因及实际采样间隔。`stop` 幂等，释放自有订阅，返回终止游标；已保存记录在保留期内仍能读。无活动任务时无采样定时器。关闭窗口不能导致第二条采集流。

## 6. debug_experiment 负责可复现实验

`plan` 输入为声明式条件、采集项、比较规则和预算。返回规范化计划、摘要指纹、预期干预、触发来源、有效期和缺失条件。`start` 绑定计划、目标代次和权限，再次检查能力，返回 `experimentId`。Host 本地执行，禁止任意脚本。修改条件、板卡或扩大干预必须重新校验。

```json
{"action":"plan","sessionId":"s1","generation":3,"trigger":{"source":"serial_event","streamRef":"rx","contains":"RX ready"},"collect":[{"kind":"event_interval_ms"}],"compare":{"metric":"event_interval_ms","op":"gt","threshold":2000},"repeat":5,"timeoutMs":30000,"onGap":"invalidate"}
```

上例阈值仅用来验证逻辑。首个事件建立基准，连续 6 个有效事件才形成 5 个间隔。用主机到达时间只能说明主机观测间隔。实机先核实已有流确实周期输出，若仅开机输出则选择真实重复事件并记录选择依据，不为凑次数复位板卡。

- 状态按 `planned → armed → collecting → completed / timed_out / cancelled / failed` 发展，清理进行中单独显示。先注册监听和起始游标再确认 armed。按来源及序号去重，默认不消费历史。触发过快时记录漏触发，不无限排队。声明时间窗口、重入策略和是否允许干预。
- 采集可选事件字段、同源快照或获准的 capture。后者复用控制器和累计暂停预算，不能靠实验绕开单次授权。共享外部 trace 时只释放自有引用。禁止递归实验。取消后不得开始下一轮，当前操作清理结束才报告终态。
- `status` 给进度、已触发数、有效数、无效数和剩余预算。`result` 给计划指纹、固件/ELF 依据、运行编号、样本范围、通过/异常/无效计数、最小/最大/均值、异常样本及证据引用。无样本不能判通过。跨缺口的间隔无效。超时保留已有样本，明确未完成。跨运行对比必须标注固件、配置和时钟差异。
- 高速 ADC/DMA 场景应由设备端硬件或固件留下同一触发序号的前后记录，Host 负责归集和验证。没有对应证据时报告不支持，不能由两次主机读数推断微秒级因果关系。

## 7. 交付验收清单

每条记录输入、期望、实得、来源、原始证据引用和清理结果。正常路径用真实 MCP 客户端走到 Host、适配器、设备和可见窗口。危险失败场景用可控模拟注入，分别列报。复用 S3 证据只作回归基线，新增入口需重跑。STM32 未接通时单列未验。

| 编号 | 场景与判据 |
|---|---|
| A1 | `tools/list` 有五个独立入口。全部既有工具可用，无第六个万能 debug。禁用真实调试时无后台进程，调用不会暗中启用。 |
| A2 | 无探针、仅探针、目标不匹配、同设备竞争、重连旧代次。均不得误操作。连接期暂停或复位如实显示，CPU1 未确认不影响 CPU0 单列。 |
| A3 | 一次 capture 后读取 PC、PS、A1 和未采变量。历史读不发硬件命令，越界、读清零、过期引用分别拒绝。 |
| A4 | 运行进入再恢复，已停进入保持已停。注入读取超时、取消、断连、并发断点、恢复失败，逐项断言命令顺序、最终状态和告警。重复请求不能二次暂停。 |
| A5 | 注入 6 个事件，容量 4，从起点读应只留 3–6，明确覆盖 2 条。两个独立读者、重复 stop、停后回读均正常。真实 S3 另交一段可核对的事件记录。 |
| A6 | 合成事件时间为 0、1000、2000、4500、5500、6500 ms，按示例应得 5 个间隔，均值 1300 ms，异常仅第 3 个 2500 ms。另测缺口、零样本、取消和迟到事件。实机重复事件单独附原始序号、计算及异常引用。 |
| A7 | UI、MCP 和归档的操作号、核状态、来源、恢复结论一致。摘要截断可展开，过期标注。清理后核对自有进程、监听、句柄、订阅、断点及串口恢复。 |
| A8 | 无权限调用 reset、实验夹带未授权 capture、错误核、过期计划、陈旧停止编号均应在触碰硬件前失败。审核日志能追溯拒绝原因。 |

### 预算与实施顺序

按 18,432 B（owner item 176 方案 A 放宽）守卫统计全量序列化 UTF-8 字节，保存基线、五工具逐项字节、最终总量和测试脚本。先去重复说明，将长示例和动态能力放到文档及 capabilities，保持参数可发现、可校验。若仍超限，交实际差额和选项，不私改预算、不砍工具、不弱化校验。按既有资源模板对照未启用、空闲会话、持续 trace、实验中、关闭后 60 秒，分别记录 Host、工具树、缓冲上限、CPU、丢失与清理情况。沿用未使用时无后台扫描和单会话预算，新增持续负载单独给出实测。

1. 先提交契约、动作与权限矩阵、错误结构、能力表、示例和 A1/A8 测试。对照已有实现列出差异。
2. 在现有 Host 上完成 session，再打通 capture → inspect → close，验证状态恢复。随后 trace → experiment 共用同一事件记录与采集逻辑。
3. 对每项给出已实现、模拟通过、实机通过、未验和不支持的边界。评审按 A1–A8 复查。五项全部有可用路径后才能称为五工具交付。打包、安装、设备操作沿用用户已授权范围，本稿不扩大发布或硬件权限。

---

# 附录 A：实现约定、字段映射与差异矩阵

- 来源：`deliverables/design-input/明窗-Debug五工具实施规格-v2.0.md`（2026-12-18，嵌入式专家）。
- 原文版本：v2.0；本文件第 1–7 节与来源逐字相同（sha256 `b53ea8777380e928c5f3eff4bd7df168852e4d7d52d560f409b44f6ed85c6aca`）。
- 本附录是实现约定，不改变 v2.0；任何对外行为差异在 §A.7 单独列出。
- 本期仓库分支：`yanen-bohoon/debug-product`；工作区 `debug-d0`。
- **v1.3（item 131，2026-12-19）更新**：旧 D1 `sim.debug` / D4 `debug.openocd` 壳能力、驱动与专用服务已删除；下文 A.4/A.7/B.5 中“D4 壳入口保留/组合根互斥关闭”是 v2.0 时期历史决策，已被本条取代。五工具名称/动作、授权与拒绝规则、只读证据通道不变；执行器/适配器/会话共享部分保留。

## A.1 五个公开工具与内部类名

| 公开工具 | 独立动作 | 工具内动作 | 实现入口 |
|---|---|---|---|
| `debug_session` | `debug.session` | `probes/open/state/capabilities/close` | `createDebugToolService().command()` |
| `debug_inspect` | `debug.inspect` | `read` | 同上 |
| `debug_control` | `debug.control` | `plan/capture/halt/resume/reset/step/breakpoint_*/watchpoint_*` | 同上 |
| `debug_trace` | `debug.trace` | `start/status/read/stop` | 同上 |
| `debug_experiment` | `debug.experiment` | `plan/start/status/result/cancel` | 同上 |

内部类/模块：

- `host/debug-tool-service.js`：五工具共享执行路径；会话、快照、trace、实验计划与授权。
- `host/debug-tools-contract.js`：五个工具名/动作名/错误码/上限/可读内存区（L0 唯一来源）。
- `host/debug-tool-actions.js`：五个动作行；只做形状检查，业务在服务层。
- `host/debug-openocd-adapter.js`：D4 适配器扩展 `state/capture/live-read/halt/resume`。
- `host/debug-session.js`：复用 D1 的 `DebugSession`（单在途、generation、取消、closeOnce、摘要）。
- `host/device-service.js`：复用 1A 的 Device/Endpoint/Run 模型。
- `host/debug-experiment-math.js`：样本有效性/间隔/异常的纯计算。
- `host/debug-event-source.js`：trace/experiment 共用的真实串口事件采集骨架（忽略历史快照、只交 RX 行、源丢失回调）。
- `host/device-actions.js`：既有 `devices.state.recent.feedback` 循环加入 `debugTools.feedbackFor()`，窗口与 MCP 读同一份摘要。

五个动作**不加入** `host/protocol.js` 的既有 41 个公开动作表；`host/actions.js` 新增
`dispatchDebug()`，与 `dispatch()` / `dispatchShell()` 共用同一个 `runRequest`（令牌、
参数、作用域、身份、操作登记、信封都不另写）。Phase 2A 决策：**`/rpc` 不接受 `debug.*`**
（仍只认 41 个公开动作与既有壳能力），`/mcp` 的 tools/call 选择这条登记表；stdio MCP 代理把
五工具改走 `/mcp`。选择登记表不是授权。`debug.*` 是新的动作族，不在既有 G4 静态守卫的族表内
（G4 的已知边界），因此动作名只由 `host/debug-tools-contract.js` 一份来源提供，并由本契约与
测试逐项核对。

## A.2 既有字段 → v2.0 字段

| 既有字段/机制 | v2.0 对外字段 | 说明 |
|---|---|---|
| Device（`deviceId`、绑定、六轴） | `deviceRef` / `state.device` / `capabilities` | 设备身份沿用 MAC（`esp32s3:<MAC>`）；六轴写入既有设备摘要，不新增日志。 |
| Endpoint（kind=`probe`，locator `usb-jtag://303A:1001/<mac>`，generation） | `probeRef`、`state.probe`、`generation` | `open` 校验打开到的设备与 `deviceRef` 一致；端点代次保留在 `session.endpointGeneration`。 |
| Run（`runId`、bootEpoch） | `runId` | `open` 创建；`capture` 可复核；`close` 收尾。 |
| Session（D1 `DebugSession`：`sessionId`/`generation`/state/command/counters） | `sessionId`、`generation`、`state` | 每次重连 generation+1；旧代次 `stale_session`。 |
| 串口 Session（`services.sessions`） | `debug_trace.streamRef` | 只传受控引用；不传路径，不新开 COM 口。 |
| Operation registry（`operationId`、请求号、取消/期限） | `operationId`、`requestId` | `requestId` 做幂等/冲突；`operationId` 走既有操作登记与取消。 |
| `stopId`（本期新增） | `stopId` | 每次停止/手动 halt 生成；`capture`/`resume` 可带，不匹配 `stale_stop`。 |
| `snapshotId`（本期新增） | `snapshotId` | 只由同一次 capture 生成；历史读只按它解析。 |
| `traceId` / `planId` / `experimentId`（本期新增） | 同名 | trace 有界环形缓冲；实验计划有指纹/有效期。 |
| 设备六轴（interface/probe/target/cpu/firmware/occupancy） | `state`/`capabilities`/`close` | 不新增状态源；capabilities 的四个维度是派生视图。 |
| F1 身份/能力（`client-identity.js`） | 调用主体/项目/授权 | 只读 `ctx.identity`；不读请求体自称。 |
| F2 取消（`operation-registry.js`） | `requestId`/`operationId`/`timeout` | 长操作可 status 复查；不自动重放；capture 取消仍走恢复清理。 |
| F3 输出限制（bounded text/ring） | snapshot 上限、trace 环形缓冲、`end` 游标 | 事件/快照/审计都有上限。 |
| F4 数据流/日志（既有日志设施） | `debug_trace.streamRef` | 不新增事件总线/第二套日志/WebSocket；trace 复用既有串口会话。 |
| F5 缺口（`dropped-ledger.js`） | `trace.lost/gaps`、`snapshot.missing` | 覆盖/源丢失/过滤/缺项分别记账；无法测得的源丢失写 unknown。 |
| F6 关闭/落盘水位（`log-archive.js` + closeOnce） | `close` 幂等/逐项清理 | 关闭取消在途、释放自有资源；本期不新增调试落盘流。 |
| F7 驱动能力声明（`driver-contract.js`） | `capabilities` 四维 | 五工具不新增驱动声明；D4 壳能力仍 `action:null/mcp:null`。 |

## A.3 推荐线协议字段（逐项）

`debug_session`

- `probes`：`action`；返回 `source, touchedHardware:false, startedOpenOcd:false, openedSerial:false, capturedAt, enabled, gate, probes[], unenumerated, limitations, enumeration{executed,state,reason,message,matched,authorized,unauthorized,unrecognized,target,unauthorizedProbes}`。
  `enumeration.state` 五态同源见 `DEBUG_PROBE_ENUMERATION_STATES`：`debug-disabled`（门未启用、未执行枚举，`unenumerated:"debug-disabled"`）、`no-probe`（已枚举无可用探针）、`unauthorized`（发现设备但无连接授权）、`connectable`（可用探针）、`target-offline`（已知 ESP32-S3 目标串口会话离线/深睡，等待自动重连）。
- `open`：`deviceRef, probeRef, profileRef, requestId, grantRef?, elfRef?, onClose?`；返回 `session{sessionId,generation,runId,source,state,...}, target{mac,deviceId,endpointLocator,cpu0Examined,cpu1Examination,dualCoreClaim:false}, pauseImpact, capabilities, device, runtime`。
- `state`：`sessionId, generation, refresh?`；返回 `observedAt, stale, reason, probe, link, target, cores[], resources, session`。
- `capabilities`：`sessionId?, generation?`；返回 `dimensions{hardware,driver,device,callable}, cores[], traceSources[], experiment, authorization`。
- `close`：`sessionId, generation?, reason?`；返回 `closed, alreadyClosed, cleanup{tracesStopped,experimentsCancelled,breakpointsRemoved,subscriptionsReleased,manualPause,adapterClosed,runClosed}, finalCores[], finalStateUnknown, observedAt`。

`debug_inspect`

- `read`：`snapshotId` 或 `sessionId+generation` 二选一；`items[]`，每项 `kind` ∈ `registers|memory|stack|fault|variable|tasks`，可带 `core/names/address/length/depth/name/frame`。
- 返回：`source:snapshot|live, snapshotId, sessionId, generation, runId, stopId, observedAt, consistency, items[]{status:ok|not_captured|unsafe_read|unsupported,...}, summary`。

`debug_control`

- `plan`：`sessionId?, generation?, core?, include?, actionName?`；只计算不执行。
- `capture`：`sessionId, generation, requestId, runId?, stopId?, core:0, include[], resume:"if_running", grantRef?, maxPauseMs?, maxItems?, maxBytes?`；返回 `snapshotId, before, after, stopId, restore{status,haltedByUs,readBack}, haltDurationMs, missing[], budgetExhausted, consistency, completeness`；恢复失败为顶层 `restore_failed`。
- `halt`：`sessionId, generation, requestId, core:0, expectedState?`；返回 `changed, before, after:"halted", stopId`。
- `resume`：`sessionId, generation, requestId, core:0, stopId?`；返回 `changed, after:"running", stopId`。
- `reset` / `step` / `breakpoint_*` / `watchpoint_*`：`sessionId, generation, requestId?, core, grantRef?, address?, length?, kind?, type?, expectedState?`；需要对应 `grantRef`，本期授权通过后明确 `unsupported`/`not-implemented`，不发硬件命令。

`debug_trace`

- `start`：`sessionId, generation, requestId, source:"serial_event", streamRef, filter?{contains}, durationMs, maxEvents`；返回 `traceId, state, clock, precision, actualInterval:"push-events", retainedRange, lost`。
- `read`：`traceId, after, limit`；返回严格晚于 `after` 的事件、`nextCursor`、`retainedRange`、`gaps[]`。
- `status`：`traceId`；`produced/retained/overwritten/filtered/sourceLost`。
- `stop`：`traceId`；幂等，返回终止游标；保留期内仍可读。

`debug_experiment`

- `plan`：`sessionId, generation, trigger{source,streamRef,contains}, collect[], compare{metric:"event_interval_ms",op,threshold}, repeat, timeoutMs, onGap, grantRef?`；返回 `planId, fingerprint, expiresAt, normalized, expectedInterventions, missingConditions`。
- `start`：`planId, sessionId, generation, grantRef?`；本期校验全部通过后明确 `unsupported`/`experiment-runtime-not-implemented`，不触碰硬件。
- `status/result/cancel`：`planId` 或 `experimentId`；`cancel` 后不再开下一轮，清理完成才报终态。

## A.4 差异矩阵（对照现有 D4）

| # | 维度 | 现有 D4（`debug.openocd` 壳能力） | v2.0 五工具（本期） | 处理 |
|---|---|---|---|---|
| 1 | 恢复归属 | `probe` 无条件 `halt → 读 3 个寄存器 → resume`；不记录原状态/归属；恢复失败只置 `targetStateUnknown`。 | 预检原状态；只在确认 running 且允许干预时 halt；只恢复本次暂停且同 stop 的核；恢复后读回；逐核 before/after/haltedByUs；失败顶层 `restore_failed` 且保留 snapshotId。原来已停只读；原状态未知拒绝自动暂停。 | 已在适配器 `captureImpl` + 服务 `captureNow` 重写。 |
| 2 | 历史快照补读 | 无快照；每次 `run` 都读当前寄存器。 | `snapshotId` 不可变；`debug_inspect.read` 只按同一 capture 的 snapshot 解析；缺项 `not_captured`；过期 `expired`；历史读不发硬件命令；实时读只对已验证已停核，运行核 `needs_halt`，不隐式 pause/reset/connect。 | 已实现；测试用适配器请求计数断言历史读 0 次硬件调用。 |
| 3 | 真实 trace 来源 | 无 trace；只有 Host 日志/进度摘要。 | 只接真实 `serial_event`（既有串口会话 RX 事件）；有界环形缓冲、独立游标、覆盖/过滤/源丢失区分；禁止 Host 日志冒充；禁止循环 halt/resume；RTT/SWO 未验证前明确 `unsupported`。 | trace 真实串口事件路径已实现；RTT/SWO 保留未支持标记。 |
| 4 | experiment 样本有效性 | 无实验。 | 6 事件 5 间隔（0/1000/2000/4500/5500/6500 → 均值 1300ms，仅第 3 个 2500ms 异常）；序号/时间缺口无效；无样本不判通过；超时保留样本；取消后不再开下一轮；禁止任意脚本/递归；跨运行标注固件/配置/时钟差异；主机到达时间不推断微秒因果。 | 计划/指纹/有效期/授权/取消与纯计算已实现；真实运行器明确 `unsupported`，后续单元补齐。 |
| 5 | 入口 | `action:null`、`entries:['shell']`、`mcp:null`；只有 root+shell 能经 `/rpc` 壳分派口。 | 五个独立公开 MCP 工具；项目级 MCP 令牌经 `/mcp` 调用；`/rpc` **不**接受 `debug.*`；不再要求 `humanTerminalInput`，但默认关闭与 grantRef 仍在。 | 新增 `DEBUG_ACTION_LIST` 与 `dispatchDebug`；stdio 代理把 debug 工具切到 `/mcp`；v1.3 item 131 起旧 D4 壳入口已删除，不再作为第二个进程入口保留。 |
| 6 | 授权 | root+shell 人类能力。 | 既有项目令牌/作用域 + `grantRef`（绑定项目/设备/动作/有效期，`SKYLIGHT_DEBUG_GRANTS` 配置）；capture 未带 grant 时只允许会话发起者（`actor`）；reset/step/断点/观察点必须独立 grant。 | 没有第二套令牌或第二个人机门；grant 只做 v2.0 要求的动作级/有效期绑定。 |
| 7 | 错误码 | `device/*`/`session/*`。 | v2.0 建议集合；新增 `request_conflict`（v2.0 §2.4 点名）与 `cancelled`；错误含 `stage/executed/retryable/reference/next`。 | 五工具边界做显式映射；D4 旧入口不改名。 |
| 8 | 默认关闭 | 三条门（flag+隔离 HOME+工具路径）。 | 完全复用同一门；关闭时 `probes` 只读枚举、`open` 回 `unsupported`、不构造适配器/进程/计时器。 | 已实现并测试。 |
| 9 | 预算 | 12 个工具、11,791 B。 | 17 个工具、17,636 B（≤18,432 B，owner item 176 方案 A）；五工具逐 action oneOf 同源生成。 | 见 §A.6；后续再加字段必须先压缩或评审预算。 |
| 10 | 关闭语义 | `close` 只关适配器；手动暂停不恢复（D4 未建模）。 | `close` 幂等；逐项清理；`onClose:"leave"` 默认 / `"resume_if_host_paused"` 仅在 Host capture 造成且原本 running、同一 stop 时恢复；手动暂停不被无条件 resume；恢复失败/未知显示 unknown。 | 已实现。 |

## A.5 明确未实现 / 未验边界

**已实现并测试**

- A1 五工具 `tools/list`、既有 12 工具映射不变、无第六万能 debug、禁用时无适配器/进程。
- A8 无权限 reset、实验夹带未授权 capture、错误核、过期计划、陈旧 stopId 在触碰硬件前失败；审计行可追溯拒绝原因。
- `debug_session`：probes/open/state/capabilities/close；idempotent requestId；close 幂等。
- `debug_control.capture`：预检/原状态/halt 归属/预算/恢复/读回/restore_failed/immutable snapshotId。
- `debug_control.halt/resume`：CPU0 手动暂停与恢复；close 手动暂停策略。
- `debug_inspect.read`：snapshot 历史读（不发硬件命令）、缺项 not_captured、过期 expired、live read needs_halt。
- `debug_trace`：serial_event 真实来源、环形缓冲、游标/缺口/覆盖/过滤、stop 幂等。
- `debug_experiment`：plan 规范化/指纹/有效期/授权/取消、样本有效性纯计算（A6 口径）。
- `plan`：只计算，不触碰硬件。

**明确未实现（返回 `unsupported`，不含假数据）**

- `debug_control.reset/step/breakpoint_set/remove/watchpoint_set/remove`：授权检查通过后 `not-implemented`；不写 Flash/内存。
- `debug_trace` 的 RTT/SWO/采样模式：按板卡/固件能力未验证，明确拒绝。
- `debug_experiment.start` 的真实运行器：计划/授权/有效期校验后 `experiment-runtime-not-implemented`。
- 符号化/ELF 匹配、任务/帧变量：`not_captured` 并建议下次采集；不声称已验证。

**未验**

- 真实 S3/OpenOCD 实机：本单元只用假 OpenOCD 进程 + 合成数据；`target-state`/`read-memory` 的真实 Tcl 命令映射需在后续实机单元重跑 A2–A7。D4 的 S3 证据只作回归基线。
- CPU1：S3 首验只证明 CPU0 可达；所有响应保持 `dualCoreClaim:false`，CPU1 状态 `unknown`。
- `probes` 的 USB 复合设备父/功能端点关联未实现：当前只做只读 serialport 枚举并标注 limitations；A2 实机单元补齐。

## A.6 18 KB 预算测量（owner item 176 方案 A 拍板）

按 `JSON.stringify(TOOLS)` 的 UTF-8 字节统计，守卫阈值 18,432 B（18KB，owner item 176 方案 A 批准放宽）：

| 项 | 值 |
|---|---|
| 本期前 12 工具基线 | 11,791 B（单条最长 887，既有记录） |
| 12 KB 守卫时代压缩后（Phase 2A/2B / 扩展后） | 12,214 B / 12,241 B |
| 本期 17 工具、18KB + 五工具完整逐 action oneOf | **17,636 B**（余量 796 B） |
| 测量脚本 | `scripts/debug-five/budget.mjs` |
| 单一同源 | `DEBUG_CONTROL_ACTIONS` 同时驱动 `tools/list` oneOf、工具层校验、后端校验、`capabilities.parameters.controlActions` 与 `docs/MCP-TOOLS.md` |

五个工具的全部 25 个 action 各有 `const action` + 允许参数 + `required`/`anyOf` +
`additionalProperties:false`，统一从 `DEBUG_FIVE_TOOL_ACTIONS`（`debug_control` 复用
`DEBUG_CONTROL_ACTIONS`）生成；`maxPauseMs` 仅适用于 `capture` 分支。tools/list、工具层校验、
后端校验、`capabilities.parameters` 与 docs 四处同源。后续扩容须先评审 18KB 预算。

## A.7 外部语义差异/决策（评审前先报）

1. **五个 debug 动作不在既有 41 个公开动作表内。** 它们有独立的 `DEBUG_ACTION_LIST`，经 `dispatchDebug()` 可达。**Phase 2A 收紧：`/rpc` 不接受 `debug.*`，只经 `/mcp` 与壳/测试内部 `dispatchDebug()` 可达；stdio MCP 代理把五工具改走 `/mcp`。** 避免 `/rpc` 公开动作面从 41 个悄悄变成 46 个。若评审认为 MCP 之外的 CLI 也必须走 `/rpc`，替代方案是给壳增加一条内部调试入口，而不是把 `debug.*` 加入公开动作表。
2. **grantRef 的配置方式。** v2.0 要求授权绑定项目/设备/动作/影响/范围/有效期，但未给签发者。Phase 2A 用隔离根 `debug-grants.json` 或 `SKYLIGHT_DEBUG_GRANTS` 提供 `{id,projectKey,deviceId,actions,impact,scope,expiresAt}`，并提供 `scripts/debug-five/grant.mjs issue/list/revoke`。**已收紧：capture/control/inspect-live/trace/experiment start 都需要 action-scoped grant，不再允许会话发起者隐式放行。** 若评审要求账户级审批，需另行设计入口，不能把请求体自称当授权。
3. **错误码集合。** v2.0 §2 的“建议错误码”未列 `request_conflict`（§2.4 点名）与 `cancelled`；本期都纳入并写进错误文档，未改 v2.0 已有码。
4. **trace/experiment 本期边界。** trace 只接 `serial_event`；experiment 只做 plan/校验/纯计算。v2.0 允许按能力声明未支持，但“五项全部有可用路径”需后续单元补齐真实 trace 丢失核算与 experiment 运行器。
5. **生产组合根互斥（v1.3 已收口）。** v2.0 曾在五工具启用时关闭 D4 旧壳入口；v1.3 item 131 起旧 D1/D4 壳入口、驱动与专用服务已直接删除，五工具是唯一真实调试入口；共享适配器/DebugSession/隔离测试保留，不再保留第二个进程入口。
6. **`onClose` 自定义字段。** v2.0 只要求“按会话预先约定的策略处理”，未给字段名；本期用 `onClose:"leave"|"resume_if_host_paused"`，默认 leave。

## A.8 后续拆单建议

1. **A2–A4 实机单元**：真实 S3/OpenOCD 跑 open/state/capture/inspect/close，核对 `target-state`/`read-memory` 命令映射、暂停预算、恢复失败注入、CPU1 unknown。
2. **trace 单元**：真实 serial_event 事件记录、源丢失核算、RTT/SWO 能力探测；A5 覆盖/双读者/停后回读。
3. **experiment 单元**：真实事件触发、样本窗口、超时/取消清理、跨运行比较；A6 实机原始序号与异常引用。
4. **授权/审计单元**：grant 签发/配置文件/过期清理；A8 扩展到断点/观察点；审核日志字段复核。
5. **A7 资源/UI 单元**：窗口/MCP/归档同源摘要；关闭后 60 秒资源与句柄复查；18 KB 余量重新测量。

---

# 附录 B：Phase 2A 实现与真实 S3 记录（2026-12-18）

本附录记录第二阶段 A 的实现约定、真实 S3 结果与 §8 决策状态；不改变 v2.0 第 1–7 节。

## B.1 真实 Tcl 命令映射（已用真实 S3 验证）

| 动作 | 真实 OpenOCD Tcl | 说明 |
|---|---|---|
| 选中 CPU0 | `targets esp32s3.cpu0` | 真实 OpenOCD 默认 current target 可能是 cpu1；Halt/reg/read_memory 都作用于 current target，所以 capture/step/reset/bp/wp 前必须选中 CPU0。 |
| 状态 | `esp32s3.cpu0 curstate` | 返回 `running`/`halted`；`targets` 表格也带 State，但 `curstate` 更直接。 |
| halt/resume | `halt` / `resume` | 选中 CPU0 后执行；状态读回。 |
| 内存 | `read_memory <addr> 32 <count>` | 32 位字、count=length/4；适配器按小端还原 bytes；只读、不写。 |
| step | `step` | 指令级；服务层 `level:"source"` 在缺 DWARF 时明确 `unsupported`，不静默降级。 |
| reset | `reset halt|run|init` | CPU0/CPU1 都可能被 SoC reset 影响；服务只报告 CPU1 `unknown`，不宣称双核。 |
| 断点 | `bp <addr> <len> hw` / `rbp <addr>` / `bp` | 只允许 `hw`（软件断点会写内存，明确拒绝）；句柄由服务分配，close 前移除并核验。 |
| 观察点 | `wp <addr> <len> r|w|a` / `rwp <addr>` / `wp` | 只读/写/访问类型；真实 S3 观察到 2 个硬件观察点可设，第 3 个失败；总数写 `unknown`。 |
| 断点列表 | `bp` / `wp` | 用于设后/移除后的核验，不作为容量硬编码。 |

真实 S3 上 `reg epc1/exccause/excvaddr` 可读；`reg sp` 不存在（Xtensa SP 是 `a1`）。CPU1
examination 本次实测为 `succeeded`，但本单元不读/不 halt CPU1，状态仍为 `unknown`，
`dualCoreClaim:false`——这是“观察到 examination 成功”与“未验证双核运行”的区别。

## B.2 grant（授权）收紧

- grant 配置：受控 `SKYLIGHT_DEBUG_GRANTS` JSON 或隔离 `SKYLIGHT_HOME/debug-grants.json`；
  `scripts/debug-five/grant.mjs` 提供 issue/list/revoke。文件只写隔离根，不接任意路径。
- 绑定：`projectKey`、`deviceId`、`actions[]`、可选 `impact[]`、`scope:"device"`、`expiresAt`；
  每次动作重新校验项目/设备/动作/影响/范围/有效期。
- 动作词：`capture/halt/resume/reset/step/breakpoint/watchpoint/inspect/trace/experiment`。
- **收紧**：不再有“会话发起者隐式放行”。capture/control/inspect-live/trace/experiment start
  都必须带有效 grantRef；reset/step/断点/观察点按动作分别授权；实验夹带 capture 还要求同一
  grant 覆盖 capture。
- 审计：拒绝与使用都在既有 host-audit 行记录 `grantId`/`grantResult`/`operationId`（不写完整
  grant、不写令牌）；过期/动作/设备/项目不匹配分别可追溯。

## B.3 inspect 符号/ELF

- `elfRef` 只接受受控配置（`SKYLIGHT_DEBUG_ELFS` 或隔离根 `debug-elfs.json`）里的 key，
  不接任意路径；ELF32 Xtensa 解析 `.symtab`、build-id。
- capture 时按 ELF 符号地址把变量/`pxCurrentTCBs`（或 `pxCurrentTCB`）所需内存加入同一
  快照；inspect 只用快照内存本地解码，缺变量/缺符号 `not_captured`，不访问当前硬件补齐。
- 设备固件 build-id 未读时所有符号标 `symbolMatch.verified:false`；只给原始地址/未验证值。
- `tasks` 只在 CPU0 解 `pxCurrentTCBs[0]`/`pxCurrentTCB` 指针，不解 TCB 全布局；当前
  receiver 固件 ELF 无该符号，真机明确 `not_captured`。变量真机用 `owner-receiver.elf` 的
  `ESP_HAL_WAKE_LOCK_COUNT` 验证。

## B.4 Phase 2A 真实 S3 结果（run-final3，69/69 检查通过）

- 前置：COM19/MI_00/PnP、MI_02、真工具 SHA256/4,131,328 B、无其他 OpenOCD/electron/skylight；
  serial pre/post COM19 均打开并有 `RX ready`。
- 真实路径：probes（不启动 OpenOCD）→ open（MAC、CPU0 examined、CPU1 examination 实测
  succeeded 但状态 unknown、connect halt/Reset cause 3 如实记录）→ state/capabilities →
  capture（before running/after running/restore resumed、pause duration）→ snapshot inspect（PC/PS/A1、
  ELF 变量、缺变量 not_captured、tasks not_captured）→ 实时读 running 拒绝 needs_halt、halt 后
  成功 → reset halt（stopId/rebind、CPU1 unknown）→ step → hardware breakpoint hit stopId →
  watchpoint set/remove → close（debug register cleanup、pid 不存在、Tcl 端口拒绝、串口恢复）。
- A7：真实 Electron 窗口既有 `[data-sh-device-summary]` 显示同一 capture operationId、
  `core=running`、`restore=resumed`、`source=real`；MCP/窗口/审计同一摘要。
- A8：无 grant reset、错误核、陈旧 stopId、未知 MMIO、实验未授权 capture、无 grant 断点都
  在触碰硬件前失败；host-audit 记录 debug 动作与 grant 拒绝。
- 失败注入（假工具）：读取失败仍 resume、hang-resume 顶层 restore_failed、并发 open 只启一个
  适配器、并发 capture 控制 busy、过期快照、未授权/过期/wrong-action grant、断点/观察点
  资源与移除、ELF 合成变量/任务。

## B.5 §8 决策状态（Phase 2A，仍待专家评审）

1. `/rpc` 不接 debug.*；MCP-only + 壳内部 dispatch；stdio 代理改走 `/mcp`。替代方案见 §A.7。
2. grant 收紧为 action-scoped；无会话发起者隐式放行。签发入口为隔离根 CLI/配置；若评审要求
   账户级审批，需要另行设计入口，不能把请求体自称当授权。
3. 错误码保留 `request_conflict`（v2.0 §2.4 点名）与 `cancelled`（取消终态）；其余用 v2.0
   建议集合。
4. v1.3 item 131 起旧 D1/D4 壳入口已删除（v2.0 曾为互斥在五工具启用时关闭 D4 入口）；
   五工具是唯一真实调试入口，共享适配器/DebugSession/隔离测试保留。
5. `onClose:"leave"|"resume_if_host_paused"` 保留；默认 leave，手动暂停不自动恢复。
6. trace/experiment 真实运行器仍留 2B；本单元未改其契约/接口。

## B.6 测试与未实现/未验（2B 与后续）

全量 `npm test`：1949 总 / 1932 过 / 7 红 / 10 跳过；7 红与既有基线同名（ensure-electron 4、host-composition 2、intermittent-tools 1）。五工具定向 15/15、grant 2/2、MCP face/proxy、编码 drift 9/9。

### 未实现/未验

- 真实 trace RTT/SWO/源丢失核算、experiment 真实运行器。
- 真实断点命中当前用“halt 后 PC 匹配自有断点地址”推断；watchpoint 命中/Stop 原因未由
  OpenOCD 事件流直接证明，写 `watchpoint_or_halt`/unknown，不冒充。
- 源码级 step、DWARF 行表、完整 FreeRTOS TCB 任务列表；当前明确 unsupported/not_captured。
- CPU1 未读/未 halt；examination succeeded 只是 OpenOCD 事实，不是双核运行证据。
- 真实 reset 的 CPU1/串口副作用按现场记录；不承诺无扰。

---

# 附录 C：Phase 2B 真实 trace / experiment 运行器（2026-12-18）

## C.1 debug_trace

- 真实来源：`serial_event`（既有串口会话 RX 事件），每来源一个 trace 生产者；多个读者用
  `read(traceId, after, limit)` 各自游标。事件带 `seq/source/generation/hostTime/hostMonotonic/clock/
  deviceTime(null)/evidenceRef`；主机到达时间不推断设备时间。
- 有界环形缓冲（`maxEvents`，A5 最小 4）；覆盖计入 `lost.bufferOverwrite`，`read` 返回保留范围和
  gap；过滤单独计数，不冒充丢失；源状态错误/断开时 `sourceLost:true` 并停止，无法测得的源丢失
  写 `'unknown'`。`stop` 幂等、释放订阅，停后保留期仍可读；没有活动 trace 时没有采样计时器。
- RTT：当前 OpenOCD 构建/固件通道未验证，能力表 `unknown`，`start source:"rtt"` 明确
  `unsupported{reason:'trace-source-unavailable'}`，不产生假事件。SWO：ESP32-S3 Xtensa 当前
  设置 `unsupported`。禁止 Host 日志冒充设备指令跟踪，禁止循环 halt/resume 采样。

## C.2 debug_experiment

- `plan` 规范化、指纹、有效期、触发来源、缺失条件；`start` 绑定计划/代次/授权，先在 serial
  会话上注册监听（`createSerialEventSource` 的 snapshot 只用于起始游标，不消费历史），再 armed；
  serial_event 推送源没有可用的设备序号时记录 `startCursor:null`/`cursorAvailable:false`，
  不伪造游标。
- 状态 `planned → armed → collecting → completed/timed_out/cancelled/failed`；清理进行中
  `cleaning`。首个事件只建立基准，`repeat+1` 个有效事件形成 `repeat` 个间隔。按来源序号去重
  （无序号时用主机时间+文本兜底）；重复/迟到/过滤分别计数；触发过快不无限排队。
- 超时停止源/计时器但保留已有样本；取消后不再开下一轮，清理完成才终态；无样本 `pass:false`；
  跨缺口间隔无效（`onGap`）；`onGap:"fail"` 在首个无效间隔失败。结果带计划指纹、运行/固件/ELF
  依据、样本范围、min/max/mean、异常/无效样本、原始事件、宿主观测时钟和跨运行比较注记。
- 授权：`start` 需 `grantRef action=experiment`；计划含 capture 时同一 grant 还需覆盖 capture。
  `capture` 采集本身在本单元明确 `unsupported{reason:'capture-collect-not-implemented'}`，不绕过
  单次 capture 授权，不递归实验；事件字段采集可用。
- A6 真实 S3：接收机周期 `RX ready` 约 5s；plan repeat 3、阈值 10s、gap 15s，real run-final 收到
  4 个事件/3 个间隔，均值 5001ms，全部有效、无异常、pass；RTT/SWO 启动按能力表拒绝。

## C.3 A5/A6 证据与未验

- A5 真实：serial_event trace 收到 3 个 `RX ready`（间隔 4998/5000ms），双读者游标、stop 幂等、
  停后回读；`lost.sourceLost:'unknown'`（无源丢失证据）。
- A5 模拟：容量 4 + 6 事件保留 4、覆盖 2、gap 1–2；双读者；stop/停后回读；注入源 error 后
  `sourceLost:true` 并停止。
- A6 合成：0/1000/2000/4500/5500/6500 → 5 间隔、mean 1300、仅第 3 个 2500 异常；序列缺口无效；
  零样本超时 no_samples；取消释放订阅、不再开下一轮。
- 未验/边界：RTT 真实通道（当前 unknown）、SWO（S3 unsupported）、experiment capture 采集、
  源码级/DWARF、跨运行自动比较（只提供 context 注记）、真实源丢失（当前只能写 unknown）。
- 全量 `npm test`：1952 总 / 1935 过 / 7 红 / 10 跳过；7 红与既有基线同名（ensure-electron 4、host-composition 2、intermittent-tools 1）。
- 18 KB（owner item 176 方案 A）：`JSON.stringify(TOOLS)` = 17,636 / 18,432 B（余 796 B，五工具完整逐 action oneOf）。
