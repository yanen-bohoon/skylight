# 调试场景 MVP 设计（item 90）

- **状态**：设计草案，供协调者与 owner 评审；评审通过后才进入实现。
- **日期**：2026-12-17。
- **分支**：`debug-mvp-design`，从 `main` 的 `5f321e2` 切出。
- **本卡产出**：只新增本文档；不改业务代码、不改测试、不安装工具、不连接或操作任何真实探针/目标。
- **本机事实的核对方式**：只读的 PATH/`where` 查询与 Windows PnP 设备枚举（见 §8.1），没有打开探针、没有 halt 任何目标。

---

## 0. 结论速览

| # | 设计问题 | 结论 |
|---|---|---|
| 1 | 进程模型 | **OpenOCD 受管子进程，每个调试会话一个**；控制面走 **OpenOCD Tcl RPC**（回环 TCP），不用 GDB MI，telnet 只作排障备选；探针独占、端口由 Host 分配、崩溃不静默重启。 |
| 2 | 动作面 | 新增 `debug` 族 **12 个动作**（Phase 1 接线 7 个，Phase 2 再接线 5 个），全部走现有 `host/actions.js` 分派器、`host/operation-result.js` 的 `failure()/serviceFailure()` 与错误码族；新增 **`debug/` 族**，不建第二套错误码。 |
| 3 | MCP 工具面 | **只加 1 个 action 型工具 `debug`**（12 → 13 个工具）；单条描述目标 ≤900 字符、硬上限 ≤1200；工具 JSON 建议把总预算从 12 KB 调到 16 KB（论证见 §5.3）。 |
| 4 | 会话/日志/审计 | 复用 `SessionRegistry`，新增会话种类 **`debug`**；日志进同一份会话归档（`meta.kind:"debug"`，行仍只用冻结的 `s:"sys"`）；审计进 `host-audit.json`，记录“谁、什么探针、什么目标、什么动作”，**不记内存/寄存器值、不记 ELF 路径与内容**。 |
| 5 | 安全 | 默认 **只读、不隐式 halt**；R1 读内存/寄存器要求目标已 halted；R2 halt/resume 要 `control:"full"` + `confirm:true` + `reason`；R3 reset/load 要 **plan token + reason**，MVP 默认 **human-only**；load 只允许写入目标 RAM 范围，**任何 flash 段一律拒绝**。 |
| 6 | Windows | Host 在 Windows；OpenOCD 按“用户指定 → PATH → winget/xpack 包目录 → 常见目录”发现，**Host 不自动安装**；本机 ST-Link 已绑定 WinUSB（2.2.0.0），无 OpenOCD；winget 可见 `xpack-dev-tools.openocd-xpack 0.12.0-7`；mingw `gdb.exe` 不是 ARM GDB，不使用。 |
| 7 | 验证 | Phase 1 以“attach 前后目标状态不变 / 读寄存器与内存 / 拔出恢复 / 审计落盘”验收；Phase 2 以“halt 后寄存器稳定、reset、RAM-only load-and-run 的 LED/串口输出、flash 段被拒”验收；**没有 owner 书面授权，不得 halt 正在运行的目标**（§9.1）。 |
| 8 | 演进 | 先 ST-Link/STM32；OpenOCD 配置可扩 J-Link/CMSIS-DAP/RP2040；FPGA（openFPGALoader）与 Zynq（XSCT）是**独立后端**，不塞进 `debug.*`；烧录（flash/QSPI/选项字节/解锁）不在本设计内。 |

---

## 1. 目标与非目标

### 1.1 Phase 1：只读调试（第一个可验收切片）

给明窗加一个**调试驱动面**（debug），以本机 ST-Link + STM32 为第一个真实目标：

1. **探针与目标识别**：列出可用探针（ST-Link 先行，J-Link/CMSIS-DAP 可扩展）、探针稳定标识、目标芯片标识/电压/状态；不要求用户手工填 COM 端口。
2. **只读调试**：
   - `attach`：建立调试会话、启动受管 OpenOCD、读取目标身份与状态；**不主动 halt、不 reset**。
   - 读寄存器（仅目标已 halted）。
   - 按地址/范围读内存（每次有上限、全程审计；默认不隐式 halt）。
   - 读目标状态（running/halted）与调试会话日志。
   - 调试日志进入会话日志（实时缓冲 + 落盘归档）。
3. **可观测**：调试会话出现在 `sessions.list`、事件面、审计与日志归档里；人类面板与 Agent 看到同一份会话/日志。

### 1.2 Phase 2：受控执行

4. **halt / resume / reset**：分级确认；reset 默认“复位后停住”（`mode:"halt"`），`mode:"run"` 必须显式给。
5. **load-and-run**：把 ELF 加载到 **RAM** 并运行；只允许落在目标 profile 声明的 RAM 范围内；**绝不写 Flash/QSPI/选项字节**。
6. **断点/单步**：**不进 MVP**。理由见 §1.3；Phase 2.5 再评估。

### 1.3 非目标（本设计明确不做）

- **不写 Flash、不擦除、不写 QSPI/OTP/选项字节、不解锁/读保护、不做量产烧录**。这些留在烧录 job 模型里，与调试面分开（§4.5）。
- **不改造 `serial.flash`**：ESP32/esptool 路径保持原样；调试面不是第二条烧录路径。
- **不做 GDB 调试器集成**（MI、断点符号、watch、RTOS 感知、trace/SWO/ETM）。
- **不做完整 IDE/UI 改版**：本文只定义 Host 侧能力与最小可观测面；界面实现另开卡。
- **不把断点/单步塞进 MVP**：断点要处理硬件断点数量、目标特定 patch、步进中断语义与 UI 单步状态机，风险与工作量都显著高于 halt/resume/reset/load；先把“能停、能看、能装、能跑”做对。
- **不安装 OpenOCD/驱动、不修改系统驱动绑定**：Windows 驱动是人工/管理员动作，Host 只发现并引导（§8）。

---

## 2. 现状与约束

### 2.1 明窗现有机制（本设计要复用的部分）

| 机制 | 位置 | 对本设计的含义 |
|---|---|---|
| 组合根 | `app/main.mjs`、`app/services.mjs:91` | 所有服务只在 `app/` 里 `new`；调试服务也必须在这里装配（G3 单一组合根）。 |
| 动作面 | `host/protocol.js:74` 的 `ACTION_NAMES`（41 个）、`host/actions.js:705` 的 `BOUND`、`:719` 的 `ACTION_PARAMS`、`:1921` 的 `createActionDispatcher`、`:1953` 的 `dispatch` | 新增动作 = 在 `ACTION_NAMES` 加族/名字 + 在登记表加行 + 在参数表加字段；不另写分派器。 |
| 参数与授权顺序 | `host/actions.js:1953`：令牌形状 → `client.kind` → 动作存在 → 参数 → `clientRegistry.authorize(token, hint)` → mcp 收紧 → 处理器 | 调试动作自动继承这套顺序与作用域；作用域只由令牌给，不从参数拼。 |
| 结果与错误 | `host/operation-result.js:133` `failure()`、`:150` `serviceErrorCode()`、`:25` `SERVICE_ERROR_PREFIXES`、`:50` `ERROR_CODE_FAMILIES`；`host/actions.js:176` `ok()`、`:181` `serviceFailure()` | 成功 `{ok:true,value}`，失败 `{ok:false,error:{code,message,details?}}`；参数错统一 `session/validation-failed`（`host/protocol.js:192`）。 |
| 会话 | `host/session-registry.js:16` `SESSION_KINDS`、`:27` `SessionRegistry`；`host/serial-service.js:507` `listSessions`、`:531` `#projectSession`、`:965` `findSerialSession`；`host/session-state.js:5` 五个公开状态、`:10` 内部状态表 | 注册表是“哪些会话开着”的唯一事实来源；新增会话种类 = 加 kind + 加投影分支，不是每个调用点加谓词。 |
| 事件 | `host/host-events.js`、`host/protocol.js:127` 的 15 个事件名 | 不新增事件名；状态迁移由服务在自己的迁移点 `publish`，动作层不补发。 |
| 审计 | `host/host-audit.js:31` 字段表、`:53` `AUDITED_VERBS`、`:101` `HOST_AUDIT_DETAIL_KEYS`、`:270` `HostAuditLog` | 新增 `debug` 动词/`sessionType`/白名单键；`recordBestEffort` 写失败不改变动作结果。 |
| 日志 | `host/log-archive.js:53` `LOG_RECORD_KINDS`（冻结 `rx/tx/flash/sys`）、`:256` `recordKindOf`、`:1406` `openSession`；`host/log-persister.js:24` `attachLogPersister` | 调试行归档必须落进冻结格式：**不新增 `s` 值**；用 `s:"sys"`，在会话行模型里用 `source:"debug"` 区分。 |
| MCP | `host/mcp-face.js:100` `TOOLS`、`:352` `TOOL_ACTIONS`、`:43` `withProject`、`:530` `rpcRequest`、`:591` `mcpResult` | 工具面唯一一份定义；本次**不修改** `host/mcp-face.js`（并行压缩分支正在改它），设计只给方案。 |
| 烧录 | `host/flash-tool.js:738` 的单飞与 `host/actions.js:1149` `runSerialFlash`；`host/serial-service.js:1534` `withFlashSuspended` | 烧录是“挂起串口会话 + esptool 子进程”的独占窗口；调试面**不复用**这套 job 模型（§4.5）。 |
| 分层守卫 | `docs/ARCHITECTURE.md` 的 L0–L5、G1–G4；`test/architecture.test.mjs` | `host/debug-*` 必须按层放置；动作名/事件名只能来自 `protocol.js`；新族加入后 G4 会自动覆盖该族字面量。 |

### 2.2 为什么不能把调试塞进 `serial.flash`

`serial.flash` 的模型是：**一个已有串口会话**被 `withFlashSuspended` 挂起 → esptool 子进程独占 COM → 输出以 `source:"flash"` 写回同一缓冲区 → 恢复会话。它解决的是“ESP32 通过串口烧录”。

调试是另一条物理与协议路径：ST-Link 是 **USB 调试探针**，不是 COM；OpenOCD 需要长期持有探针、维护目标状态、保持断点/会话；它的产物是“寄存器/内存/执行控制”，不是“把固件写进 Flash”。把两者塞进一个 job 模型会迫使 `withFlashSuspended` 认识非串口传输、迫使 esptool 参数表承载调试参数——这是两种变更理由，不是一种。

**共用的只有三样**（有意为之，不是复制）：
- 单飞/独占的**设备操作锁**（project 级，见 §4.5）；
- 审计词汇与 `recordBestEffort` 纪律；
- `failure()/serviceFailure()` 的错误包装与 `debug/` 新族。

### 2.3 本机事实（2026-12-17 只读核对）

| 事实 | 值 | 影响 |
|---|---|---|
| ST-Link | `USB\VID_0483&PID_3748\6&61C3BDB&0&11`，`Class=USBDevice`，`Status=OK`，友好名 `STM32 STLink` | 是 USB 设备、**不是 COM 口**；`host/port-catalog.js` 只看串口，所以调试面必须有自己的探针目录（§3.3）。 |
| ST-Link 驱动 | `DEVPKEY_Device_Service=WinUSB`，驱动版本 `2.2.0.0`，Provider `STMicroelectronics`，`oem28.inf` | OpenOCD 的 libusb 后端可走 WinUSB；这是好消息，但仍需 spike 实测（§8.3）。 |
| OpenOCD | WSL 与 Windows 的 PATH 都没有 `openocd` | MVP 必须能做“工具缺失”的诚实报错与引导（§8.6）。 |
| GDB | 只有 mingw64 的 `gdb.exe`（`BrechtSanders.WinLibs.POSIX.UCRT` 包），没有 `arm-none-eabi-gdb` | 不能用 mingw gdb 调 ARM；这支持“不用 GDB MI”的选型（§3.2）。 |
| winget | `winget 1.30.320`；`winget search openocd` 可见 `xpack-dev-tools.openocd-xpack 0.12.0-7` | 可作为**人类**安装渠道的引导；Host 不自动安装。 |
| WSL | 无 USB 直通 | 明窗 Host 必须在 Windows 侧；WSL 里的 agent 只能通过动作面访问 Host（§8.5）。 |

> 说明：本节只做了只读枚举/查询，没有打开探针、没有连接目标、没有 halt。任何实机验收都需要 owner 授权（§9.1）。

### 2.4 工具预算与冻结契约

- MCP 工具面当前 **12 个工具**；并行分支 `batch-cleanup-mcp-desc` 已把描述压到“每条目标 ≤900 字符、硬守卫 ≤1200 字符、`JSON.stringify(TOOLS)` ≤12 KB”（实测最长 887 字符、总计 11,791 字节）。本设计必须在这个纪律下做加法（§5.3）。
- 动作名与事件名是冻结契约：动作名只能来自 `host/protocol.js` 的 `ACTION_NAMES`；事件面保持 **15 个**不变。新增 `debug` 族会把动作数从 **41 改为 53**，所有计数文档与守卫必须同步（§12）。
- 日志文件格式冻结：`lines.ndjson` 的 `s` 只允许 `rx|tx|flash|sys`。调试日志用 `s:"sys"`，不新增枚举值（§6.3）。

### 2.5 本卡边界

- **允许**：读代码、写本文档。
- **禁止**：改业务代码/测试；碰 `app/migrate.mjs`、`shell/userdata-migration.mjs`、`shell/main.mjs`、`scripts/serial-cli.mjs`、`host/mcp-face.js`、任何测试文件；安装 OpenOCD/驱动；连接/halt 真实探针/目标；动真实数据目录；碰其他工作区；push/PR；改版本号。

---

## 3. 方案选型（进程模型 / 工具链 / 协议）

### 3.1 进程模型：受管 OpenOCD 子进程（每个调试会话一个）

**结论：OpenOCD 作为 Host 的受管子进程运行；一个调试会话一个 OpenOCD 进程；Host 分配回环端口并独占探针。**

```
Host (Windows Node 进程, app/main.mjs)
 ├─ DebugService (L3)            ← 会话簿记、探针独占、设备操作锁、审计挂钩
 │   ├─ ProbeCatalog (L1)        ← 被动枚举（Windows PnP），不认领 USB 接口
 │   └─ DebugSession (L2)        ← 目标状态、行缓冲、订阅者、OpenOCD 子进程句柄
 │        ├─ OpenOCD RPC client (L1)  ← 回环 TCP，Tcl RPC
 │        └─ child_process.spawn(openocd.exe, args)  (L1 适配器内)
 └─ SessionRegistry (L3)         ← kind:"debug" 的条目与 serial/ssh 同表
```

**为什么一会话一进程，而不是全局一个或每动作一个：**

| 方案 | 问题 |
|---|---|
| 全局一个 OpenOCD 管所有探针 | 不同探针/目标的状态、断点、复位语义互相污染；一个探针崩溃拖垮全部；无法按项目独占。 |
| 每个动作起一次 OpenOCD（一次性 `-c "...; shutdown"`） | 每次 attach 都会重新 examine/可能改变目标状态；无法保持会话、断点、目标状态；启动延迟；探针被反复认领，冲突面更大。 |
| **每会话一个**（选中） | 探针独占清晰；目标状态只属于一个会话；崩溃只影响该会话；关闭即释放探针；日志归属明确。 |

**进程生命周期：**

1. `debug.open` 校验探针/工具/目标配置 → 通过 `ProbeCatalog` 确认探针存在 → 从 Host 的探针占用表抢占 `probeId` → 分配回环端口 → `spawn` OpenOCD → 等 Tcl RPC 就绪 → 读目标身份/状态 → 注册 `DebugSession`（`kind:"debug"`）→ 发 `session.opened`。
2. 运行期：每个动作一条 Tcl RPC 命令；同一会话的命令**串行化**（一条队列，避免 Tcl RPC 重入/交错）。
3. `debug.close` / `sessions.close` / Host 关停：先发 Tcl `shutdown`，等进程退出（上限 3 s），再 `SIGTERM`（上限 2 s），最后 `SIGKILL`；释放探针占用；发 `session.closed`。
4. 子进程 `exit`/`error`：会话进 `error`，发 `session.error`（`debug/probe-lost` 或 `debug/openocd-exited`）；**不自动重启**——自动重启会重新 examine/可能改变目标状态，且会掩盖“探针被拔/被别的程序占用”的事实。
5. Host 崩溃/被强杀：OpenOCD 可能成为孤儿并继续持有探针。MVP **不自动杀未知进程**；下次 `debug.open` 报 `debug/probe-busy`，错误详情给出“关闭 STM32CubeProgrammer/ST-Link Utility 或重新插拔探针”的引导。后续可在 `debug.probes` 里显示“疑似被占用”。

**端口分配：**
- 只开 **Tcl RPC** 一个回环端口；`telnet_port 0`、`gdb_port 0` 关闭；`bindto 127.0.0.1`。
- 端口由 Host 用 `net.createServer().listen(0,"127.0.0.1")` 取一个空闲端口后关闭，再传给 OpenOCD；存在极小的 TOCTOU 窗口，OpenOCD 启动失败（端口被占）时换一个端口重试，最多 3 次。
- 不使用固定 6666/4444/3333：多会话并存时固定端口必冲突。

**日志采集：**
- OpenOCD 的 stdout/stderr 由 Host 逐块读取 → `LineAssembler`（L0）切行 → `DebugSession` 的有界行缓冲 + 归档写入器；行文本前缀 `[openocd]`，`source:"debug"`。
- 控制通道与日志通道分离：日志慢不能阻塞 Tcl RPC；行缓冲满了丢最旧并计数（`droppedLines`），归档队列满则按归档层既有策略计数/告警，**绝不因为日志而暂停 OpenOCD**。

### 3.2 控制协议：OpenOCD Tcl RPC（不是 GDB MI / telnet）

| 协议 | 能力 | 代价/风险 | 结论 |
|---|---|---|---|
| **OpenOCD Tcl RPC**（`tcl_port`） | `halt`/`resume`/`reset`、`reg`、`read_memory`/`write_memory`、`load_image`、`targets`、`cortex_m dhcsr`、`adapter voltage`；结构化 Tcl 值；错误以 Tcl error 返回 | Tcl RPC 的帧格式/命令返回值需按所选 OpenOCD 版本 spike 复核；文本解析仍要写一层适配器 | **选中**。能力覆盖 Phase 1/2；不需要额外工具链；能把“错误”和“正常输出”分开。 |
| OpenOCD telnet（`telnet_port`） | 同样的 OpenOCD 命令，但面向人类 | 提示符/回显/行编辑混在输出里，错误不可结构化，解析脆弱 | **不用作契约**；只作为实现期排障的备选（spike 时人工对照）。 |
| GDB MI + `arm-none-eabi-gdb` | 断点/单步/符号/ELF 语义成熟 | 本机没有 ARM GDB（mingw gdb 不是 ARM）；要再装一套工具链；MI 是第二套状态机；仍要先起 OpenOCD 的 gdb server；Phase 1 的读寄存器/内存用不上 MI 的复杂度 | **不用**。若未来做断点/符号级调试，再评估 ARM GDB，且仍不改变动作面契约。 |
| 直接 libusb/GDB remote（不经 OpenOCD） | 无 OpenOCD 依赖 | 要自己实现 ST-Link/CMSIS-DAP/J-Link 协议、WinUSB 驱动、目标 examine、Flash 算法、复位语义；工作量与风险远超 MVP；且仍然要面对驱动冲突 | **拒绝**。OpenOCD 就是这一层的成熟实现。 |

**Tcl RPC 的实现边界：**
- 新增 `host/openocd-rpc.js`（L1 适配器）：负责连接、帧读写、超时、Tcl 值解析、错误归一化；**不知道**会话/项目/审计。
- RPC 帧格式（0x1A 终止符等）以选定的 OpenOCD 0.12.0 构建为准；实现前先做 spike（§9.4），把帧格式、`reg`/`read_memory`/`load_image`/`cortex_m dhcsr`/`adapter voltage` 的真实返回抓下来。适配器隔离这一层，即使将来换成 telnet/一次性命令，动作面契约不变。
- 命令超时：读类 5 s、reset 10 s、load 30 s（可配）；超时后不盲目复用连接，先 `version` 探活；仍无响应则把会话置 `error` 并要求重新 `debug.open`。

**OpenOCD 启动参数（草案，实施时按 spike 定稿）：**

```
openocd.exe
  -s <scriptsPath>
  -f interface/stlink.cfg
  [-c "adapter serial <serial>"]        # 有多探针且已知序列号时
  -f target/<profile>.cfg               # Phase 1 可为 target/cortex_m.cfg
  -c "tcl_port <port>"
  -c "telnet_port 0"
  -c "gdb_port 0"
  -c "bindto 127.0.0.1"
  -c "init"
```

- **不执行** `halt`、`reset`、`reset init`；`init` 之后立即读 `cortex_m dhcsr` 判断目标状态。
- 目标配置的 `init` 脚本可能自带 reset/halt（不同板级 cfg 不一样）；Phase 1 优先用不带板级复位的接口+目标配置，并把“attach 前后状态不变”作为验收硬判据（§9.2）。
- `-c "adapter serial ..."` 只在序列号已知时使用；多探针且无序列号时返回 `debug/target-ambiguous`，让用户选择，不猜。

### 3.3 探针枚举与目标识别

**探针枚举（被动、不认领接口）：**
- Windows 侧通过固定脚本的 PowerShell PnP 查询（`Get-PnpDevice -PresentOnly`）读取 `Status/Class/FriendlyName/InstanceId`，在 Host 内按 VID:PID 表映射为探针类型与 `interface/*.cfg`：
  - ST-Link：`0483:3748`（V2）、`0483:374B`（V2-1）、`0483:374E`（V3）等；
  - J-Link：`1366:0101/0105/1015` 等；
  - CMSIS-DAP：按已知 VID:PID 表 + `cmsis-dap.cfg`，未知设备只列出不猜。
- 固定脚本、无用户输入拼接；`execFile("powershell.exe", ["-NoProfile","-NonInteractive","-Command", SCRIPT])`；失败时 `probeCatalog.available:false` 并附原因，不抛到动作面。
- 这是**被动枚举**：不打开 USB 接口，不触发 OpenOCD，不影响目标。
- **`probeId` 的稳定性边界**：有 USB 序列号时用 `stlink:<serial>`（跨 USB 口稳定）；没有序列号时用 `stlink:usb:<location>`（只在该 USB 位置稳定，换口会变）。`debug.probes` 的 `serial`/`location` 字段如实给出；`debug.open` 不把 `probeId` 当作跨重启的持久身份。
- 兼容路径：如果 PnP 不可用，`debug.probes` 仍返回 `catalog.available:false`；`debug.open` 可退回“只按用户给的 `probeId` 尝试”，失败时报 `debug/probe-not-found`。不在 MVP 里引入 libusb 原生依赖。

**目标识别：**
- Phase 1 默认用 `target/cortex_m.cfg`（通用 Cortex-M）启动，**只读**识别：
  - `targets` → 目标名；
  - `cortex_m dhcsr` → running/halted（读 DHCSR，不 halt）；
  - `read_memory 0xE000ED00 1 32` → CPUID（若目标允许 AP 访问；失败则 `cpuid:null`）；
  - `dap info` 的文本输出 → DP IDCODE（解析失败则 `idcode:null`）；
  - `adapter voltage` → 目标电压（驱动支持时；不支持则 `voltage:null`，不猜）。
- Phase 2（reset/load）要求具体目标 profile（如 `target/stm32f1x.cfg`）与 `host/debug-targets.js`（L0 数据）里的 RAM 范围表；`debug.open` 的 `target` 参数接受 profile id 或 `"auto"`。若会话以通用 `cortex_m` 打开，Phase 2 动作返回 `debug/target-unknown`，提示重新以具体 profile 打开。
- **不依赖用户填 COM 端口**；目标 profile 在无法自动判定时由 `debug.probes.targets` 列出可选项，用户选一次（这是目标配置，不是端口）。

### 3.4 工具链发现（Windows，详见 §8）

优先级：**用户显式配置 → PATH → winget/xpack 包目录 → 常见安装目录 → 报 `debug/tool-missing`**。Host 只发现、只报告、只给安装引导；**不自动安装、不改驱动绑定**。

### 3.5 生命周期 / 崩溃 / 独占 / 日志（汇总）

| 事件 | 行为 |
|---|---|
| 第二次 `debug.open` 同一 `probeId` | `debug/probe-busy`，details 带当前 `sessionId`。 |
| 打开失败（spawn/端口/配置/超时） | 杀子进程、释放探针占用、移除注册表、发 `session.closed`（与串口打开失败同型），返回对应 `debug/*`。 |
| 子进程意外退出 | 会话 `error`，`session.error`（`debug/openocd-exited` 或 `debug/probe-lost`）；目标保持硬件当前状态（若之前 halted 就仍 halted）；不自动 resume、不自动重启。 |
| 探针拔出 | OpenOCD 报 USB 错误/退出 → `debug/probe-lost`；会话 `error`；`debug.read` 仍可读已有日志；关闭后释放占用。 |
| Host 关停 | `drainSessions` 调 `DebugSession.close()`，杀 OpenOCD；超过总预算按现有 S4 记录 abandoned。 |
| 日志 | OpenOCD 输出 → 有界缓冲 + 归档；`source:"debug"`；不因日志阻塞控制面。 |

---

## 4. 动作面契约草案

### 4.1 通用约定（对齐现有机制）

1. **动作名只来自 `host/protocol.js`**：新增 `ACTION_NAMES.DEBUG` 族（12 个名字），`host/actions.js` 的 `ROWS_DEBUG` 按下标对齐（G4）；动作名不在 `actions.js` 写字面量。
2. **参数表只写一处**：`host/actions.js` 的 `P_DEBUG_*` 表；字段级规则放 `host/debug-parameters.js`（L0，纯数据 + 纯函数），动作层与 MCP 面共用，像 `host/flash-parameters.js` 那样在启动期校验“参数表没有漏字段/多字段”。
3. **参数错只有一个码**：`session/validation-failed`（`host/protocol.js:192`）；越权是 `session/scope-required`；令牌不对是 `host/unauthorized`。
4. **失败包装只有一份**：`failure()` / `serviceFailure()` / `errorDetails()`；新错误码全部落 **`debug/` 族**，在 `operation-result.js` 的 `SERVICE_ERROR_PREFIXES` 与 `ERROR_CODE_FAMILIES` 各加一行；入口不写 `code.startsWith("debug/")`。
5. **成功形状**：统一 `ok(value)` → `{ok:true, value:{...}}`。**不学** `serial.flash` 的裸 `{ok:true,...}`（那是历史特例，不为调试面复制）。
6. **作用域**：会话按 `project` 隔离；`debug.*` 的会话查找一律走带 `{scope}` 的注册表查询；MCP 调用继续由 `dispatch` 的 ⑤b 强制“项目级令牌 + 匹配的 `params.projectKey` 提示”。
7. **审计**：R1/R2/R3 动作与 `debug.open/close` 落 `host-audit.json`；R0 轮询（`probes/state/read`）不落，避免噪声（§6.4）。
8. **动作数量**：41 → **53**；`PROTOCOL_VERSION` 保持 2（纯加法，旧客户端忽略未知动作）；`MCP_SERVER_VERSION` 从 0.3.0 升到 **0.4.0**（新增工具）。

### 4.2 动作总表

阶段：P1 = Phase 1，P2 = Phase 2。风险级见 §7。所有动作都接受可选的 `scope` 提示（与其他动作一致；只作比对提示，不授权）。

| # | 动作 | 阶段 | 风险 | 一句话职责 |
|---|---|---|---|---|
| 1 | `debug.probes` | P1 | R0 | 列出探针、工具链状态、可用的目标 profile。 |
| 2 | `debug.open` | P1 | R1 | 建立调试会话（attach），读目标身份/状态；不主动 halt/reset。 |
| 3 | `debug.close` | P1 | R1 | 关闭调试会话并释放探针。 |
| 4 | `debug.state` | P1 | R0 | 读目标状态/身份/电压，不改变目标。 |
| 5 | `debug.registers` | P1 | R1 | 读寄存器（要求目标已 halted；不隐式 halt）。 |
| 6 | `debug.memory.read` | P1 | R1 | 按地址读内存（有上限、审计；默认目标 halted 才读）。 |
| 7 | `debug.read` | P1 | R0 | 按游标读调试会话日志（实时缓冲）。 |
| 8 | `debug.plan` | P2 | R0 | 为 R3 动作生成计划与一次性确认 token（reset/load）。 |
| 9 | `debug.halt` | P2 | R2 | 停住目标（要求 full 控制 + 明确确认）。 |
| 10 | `debug.resume` | P2 | R2 | 恢复目标运行。 |
| 11 | `debug.reset` | P2 | R3 | 复位目标（默认复位后停住；要 plan token）。 |
| 12 | `debug.load` | P2 | R3 | 把 ELF 加载到 RAM 并运行（要 plan token；只写 RAM）。 |

### 4.3 各动作参数与返回

#### 4.3.1 `debug.probes`

- **参数**：无（`scope` 提示可选）。
- **成功 value**：

```json
{
  "tools": {
    "openocd": { "available": true, "version": "0.12.0", "source": "path|setting|winget|common", "scriptsFound": true, "path": "C:\\...\\openocd.exe" },
    "gdb": { "available": false, "note": "not used by the debug face" }
  },
  "probeCatalog": { "available": true, "source": "windows-pnp" },
  "probes": [
    {
      "probeId": "stlink:usb:6&61C3BDB&0&11",
      "type": "st-link",
      "friendlyName": "STM32 STLink",
      "vendorId": "0483",
      "productId": "3748",
      "serial": null,
      "location": "6&61C3BDB&0&11",
      "status": "ok",
      "interfaceConfig": "interface/stlink.cfg"
    }
  ],
  "targets": [
    { "id": "cortex_m", "name": "Generic Cortex-M", "config": "target/cortex_m.cfg", "phase": "P1" },
    { "id": "stm32f1x", "name": "STM32F1", "config": "target/stm32f1x.cfg", "phase": "P2" }
  ]
}
```

- **路径规则**：`tools.openocd.path` 是宿主本地路径，**`client.kind === "mcp"` 时省略**（与 `serial_raw_read` 的宿主路径纪律一致）；`source` 仍可告诉调用方“从哪找到的”。
- **工具缺失**：不是失败——`available:false` + `install` 引导字段；`debug.open` 才报 `debug/tool-missing`。
- **失败**：`debug/probe-enumeration-failed`（PnP 查询自身失败且无法降级）；否则成功返回空列表。

#### 4.3.2 `debug.open`

- **参数**：

| 名字 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `probeId` | string | 是 | 1–256，非空，去控制字符；来自 `debug.probes`。 |
| `target` | string | 否 | profile id（`cortex_m`/`stm32f1x`/…）或 `"auto"`；默认 `"auto"`。 |
| `control` | string | 否 | `"readonly"`（默认）或 `"full"`；`full` 只是允许后续 R2/R3，本身不 halt。 |
| `name` | string | 否 | 0–40，trim/去控制字符；空 = 缺省，主机补 `${probeName} #n`。 |

- **成功 value**：`{ session, probe, target, openocd:{version,pid?} }`；`session` 是 11 个冻结字段 + 调试端点字段（§6.1）。
- **失败**：`debug/tool-missing`、`debug/config-missing`、`debug/probe-not-found`、`debug/probe-busy`、`debug/target-ambiguous`、`debug/open-failed`、`debug/timeout`。
- **状态语义**：不执行 halt/reset；`init` 后读 `cortex_m dhcsr`。若读到的状态是 `halted`，如实返回 `target.state:"halted"` 并在 `openocd.attachHalted:true` 标注；验收要求“运行中的目标 attach 后仍 running”（§9.2）。若所选 OpenOCD/目标配置无法避免 `init` 时 halt，该事实必须写进返回与审计，且默认只读 attach 在该配置上**不成立**（需 owner 授权或改用已知 halted 的目标）。

#### 4.3.3 `debug.close`

- **参数**：`sessionId`（必填，非空字符串）。
- **成功 value**：`{ sessionId, closed:true }`。
- **失败**：`session/not-found`、`debug/close-failed`。
- **幂等**：已关闭的会话按 `session/not-found`（与 `sessions.close` 的终态口径一致）。

#### 4.3.4 `debug.state`

- **参数**：`sessionId`。
- **成功 value**：

```json
{
  "sessionId": "debug-1",
  "target": {
    "name": "stm32f1x.cpu",
    "config": "target/stm32f1x.cfg",
    "core": "cortex-m3",
    "state": "running",
    "idcode": "0x1ba01477",
    "cpuid": "0x412fc231",
    "dbgmcuIdcode": "0x20036410",
    "voltage": 3.3
  },
  "openocd": { "alive": true }
}
```

- 所有身份字段都可为 `null`（读不到就如实为 null，不猜）；`state` 为 `running|halted|unknown`。
- **失败**：`session/not-found`、`debug/probe-lost`、`debug/timeout`。

#### 4.3.5 `debug.registers`

- **参数**：

| 名字 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `sessionId` | string | 是 | 非空。 |
| `names` | string[] | 否 | 1–32 个；每个 `^[A-Za-z0-9_.]{1,32}$`；缺省读全部通用寄存器。 |

- **前置**：目标必须已 halted；running → `debug/target-running`（**不隐式 halt**）。
- **成功 value**：`{ sessionId, state:"halted", registers:[{name,value}], target }`；`value` 为十六进制字符串（如 `"0x20004ff0"`），不返回原始字节。
- **失败**：`debug/target-running`、`debug/register-not-found`、`debug/probe-lost`、`session/not-found`。

#### 4.3.6 `debug.memory.read`

- **参数**：

| 名字 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `sessionId` | string | 是 | 非空。 |
| `address` | string | 是 | `0x` 十六进制或十进制，0 ≤ addr ≤ 0xFFFFFFFF。 |
| `length` | integer | 是 | 1–4096（每次调用上限）。 |
| `encoding` | string | 否 | `"hex"`（默认）或 `"base64"`。 |
| `allowRunning` | boolean | 否 | 默认 `false`；`true` 时尝试后台 AP 读，**仍不 halt**；失败按 `debug/memory-fault`。 |

- **前置**：默认要求目标 halted；running → `debug/target-running`，details `{state:"running", required:"halt"}`。
- **成功 value**：`{ sessionId, address:"0x...", length, encoding, bytes, target }`。
- **上限与审计**：单次 ≤4096 字节；每会话有速率/总量预算（§7.5）；每次成功/失败都落审计（地址+长度+结果，不含内容）。
- **失败**：`debug/target-running`、`debug/memory-fault`、`debug/probe-lost`、`session/not-found`。

#### 4.3.7 `debug.read`

- **参数**：

| 名字 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `sessionId` | string | 是 | 非空。 |
| `cursor` | integer | 否 | ≥0；缺省从保留的最旧行开始。 |
| `maxBytes` | integer | 否 | 1–65536；默认 8192（整行预算）。 |
| `maxLines` | integer | 否 | >0。 |
| `waitMs` | integer | 否 | 0–30000；默认 0。 |

- **成功 value**：`{ sessionId, lines:[{cursor,at,source,text,truncated?}], nextCursor, droppedLines, state, target }`；`source` ∈ `openocd|agent|human|system`。
- **失败**：`session/not-found`、`session/cursor-expired`、`session/closed`（会话已关且游标已失效时按现有串口语义）。
- **与 `logs.read` 的关系**：`debug.read` 读实时有界缓冲；已关闭会话的完整字节用 `logs.read`（按文件偏移分页），两者不互相替代。

#### 4.3.8 `debug.plan`（Phase 2）

- **参数**：

| 名字 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `sessionId` | string | 是 | 非空。 |
| `planAction` | string | 是 | `"reset"` 或 `"load"`。 |
| `mode` | string | 否 | `reset` 用：`"halt"`（默认）或 `"run"`。 |
| `elfPath` | string | 条件 | `load` 必填；绝对路径、普通文件、1 B–8 MiB。 |
| `run` | boolean | 否 | `load` 用，默认 `true`（load-and-run）。 |

- **成功 value**：

```json
{
  "planId": "plan-7",
  "plan": {
    "planAction": "load",
    "file": { "path": "C:\\build\\blink.elf", "sha256": "…", "size": 12345 },
    "entry": "0x20000101",
    "segments": [{ "address": "0x20000000", "fileSize": 4096, "memSize": 4096 }],
    "ram": [{ "start": "0x20000000", "end": "0x20005000" }],
    "run": true
  },
  "confirmToken": "<opaque>",
  "expiresAt": 1766000000000
}
```

- **校验**（在 `debug.plan` 阶段完成，执行时再复核）：ELF 魔数/类/端序/程序头合法；所有 `PT_LOAD` 段必须落在目标 profile 的 RAM 范围内；entry 必须落在某个可加载段内；文件大小/段数上限；目标 profile 必须已知。**`debug.plan` 本身不 halt、不写目标**；如果目标当前 running，load 计划带 `willHalt:true`，执行时在 R3 token 覆盖下先 halt 再加载（见 §7.2）。
- **失败**：`debug/target-unknown`、`debug/load-rejected`、`debug/plan-invalid`、`session/not-found`。
- **路径边界**：`elfPath` 与 `serial.flash.firmwarePath` 同口径——调用方给的宿主绝对路径，Host 只 `stat`/读取这一个普通文件（不递归、不跟随目录），有大小/段数上限；Host 不把路径写进审计。若要进一步限制到项目根白名单，是另一个 owner 决策，不在本设计里擅自扩大或收紧现有 `serial.flash` 的口径。

#### 4.3.9 `debug.halt` / `debug.resume`（Phase 2）

- **参数**：`sessionId`、`confirm:true`（布尔，必须为 true）、`reason`（string，trim 后 1–200，去控制字符）。
- **前置**：会话 `control:"full"`；否则 `debug/control-not-authorized`。
- **成功 value**：`{ sessionId, state:"halted"|"running", alreadyHalted?:true, alreadyRunning?:true, target }`；重复 halt/resume 幂等成功。
- **失败**：`debug/confirmation-required`（`confirm` 非 true 或 `reason` 缺失）、`debug/control-not-authorized`、`debug/busy`（设备操作锁被 flash 占用）、`debug/probe-lost`、`debug/operation-failed`、`session/not-found`。
- **安全**：halt 的目标若是“可能在生产固件上运行”，必须由 owner 授权；动作的 `reason` 会进审计，便于事后回答“为什么停的”。

#### 4.3.10 `debug.reset`（Phase 2）

- **参数**：`sessionId`、`mode`（`"halt"` 默认 / `"run"`）、`confirmToken`（来自 `debug.plan`）、`reason`。
- **前置**：`control:"full"`；有效、未过期、未使用、绑定到 `{action:"reset", sessionId, mode, clientKind, scope}` 的 token。
- **成功 value**：`{ sessionId, mode, state:"halted"|"running", target }`。
- **失败**：`debug/confirmation-required`、`debug/control-not-authorized`、`debug/human-only`（MVP 默认）、`debug/busy`、`debug/plan-invalid`、`debug/operation-failed`、`session/not-found`。
- **行为**：`reset halt` 或 `reset run`；不使用 `reset init`（它会跑目标 init 脚本，副作用不可控）。

#### 4.3.11 `debug.load`（Phase 2）

- **参数**：`sessionId`、`elfPath`、`run`（默认 true）、`confirmToken`、`reason`。
- **前置**：同 reset；且 `debug.plan` 的 load 计划已通过 RAM-only 校验；执行时重新校验文件 SHA-256 与段地址，防止“plan 之后文件被替换”。
- **成功 value**：`{ sessionId, loaded:{file:{path,sha256,size}, entry, segments}, state:"running"|"halted", target }`。
- **失败**：`debug/load-rejected`（段越界/ELF 非法/文件变化/超限）、`debug/confirmation-required`、`debug/control-not-authorized`、`debug/human-only`、`debug/busy`、`debug/target-unknown`、`debug/operation-failed`、`session/not-found`。
- **安全不变量**：执行前把**每一个** `PT_LOAD` 段与目标 profile 的 RAM 范围逐一比对；任何段落在 RAM 外（包括 Flash 地址、外设地址、未知 profile）→ 拒绝，**不向目标写任何字节**。

### 4.4 错误码表

所有新码都以 `debug/` 开头；在 `host/operation-result.js` 的 `SERVICE_ERROR_PREFIXES` 加 `debug/`，在 `ERROR_CODE_FAMILIES` 加 `debug: ["debug/"]`。参数错仍用 `session/validation-failed`；会话不存在/已关闭/越权沿用现有码。

| 码 | 何时 | details（脱敏后） |
|---|---|---|
| `debug/tool-missing` | OpenOCD 找不到/版本过低/不可执行 | `{minVersion, source, installHint}` |
| `debug/config-missing` | scripts 目录、interface/target cfg 缺失 | `{missing:[...]}` |
| `debug/probe-enumeration-failed` | PnP 枚举自身失败且无法降级 | `{cause}` |
| `debug/probe-not-found` | `probeId` 不在目录中/已消失 | `{probeId}` |
| `debug/probe-busy` | 同探针已有会话，或被别的进程占用 | `{probeId, sessionId?}` |
| `debug/probe-lost` | 会话期间探针消失/USB 错误 | `{sessionId}` |
| `debug/target-ambiguous` | 多探针/多目标且无法唯一选择 | `{candidates:[probeId...]}` |
| `debug/target-unknown` | Phase 2 动作缺少具体目标 profile | `{sessionId}` |
| `debug/target-running` | 读寄存器/内存需要 halted，但目标在跑 | `{state:"running", required:"halt"}` |
| `debug/control-not-authorized` | 会话以 `control:"readonly"` 打开 | `{sessionId, action}` |
| `debug/confirmation-required` | R2 `confirm` 不是 true，或 R3 token 缺失/过期/不匹配/已用 | `{reason:"missing\|expired\|mismatch\|consumed"}` |
| `debug/human-only` | R3 的 MVP 策略拒绝非 shell 客户端 | `{action}` |
| `debug/plan-invalid` | plan 请求非法/已失效/与执行参数不一致 | `{planId?, cause}` |
| `debug/load-rejected` | ELF 非法、段越界、文件变化、超限 | `{cause:"bad-elf\|outside-ram\|too-large\|file-changed\|no-entry"}` |
| `debug/memory-fault` | OpenOCD 报告内存访问错误 | `{address, length, cause?}` |
| `debug/register-not-found` | 寄存器名未知 | `{name}` |
| `debug/open-failed` | 启动/初始化失败（非以上具体原因） | `{cause}` |
| `debug/openocd-exited` | OpenOCD 子进程在会话期间自行退出（非探针拔出） | `{exitCode?, signal?}` |
| `debug/operation-failed` | 控制命令失败（非以上具体原因） | `{cause, openocdCode?}` |
| `debug/timeout` | RPC/启动/命令超时 | `{phase:"spawn\|rpc\|command", ms}` |
| `debug/close-failed` | 关闭时无法收尾 | `{cause}` |
| `debug/busy` | 与 `serial.flash` 的设备操作锁冲突（调试侧口径） | `{holder:"serial.flash"}` |
| `session/not-found` | 会话 id 未知或不在调用方 scope | 复用现有 |
| `session/closed` | 操作中会话被关闭 | 复用现有 |
| `session/validation-failed` | 参数/枚举/范围/路径格式错 | 复用现有 |
| `host/unauthorized` / `session/scope-required` | 令牌/作用域 | 复用现有 |

**MCP 面**：`ERROR_CODE_MAP` 只映射三个 host 码（`host/start-failed`、`host/start-timeout`、`host/unauthorized`），`debug/*` 原样透传；不新增 MCP 专属错误码。

### 4.5 与 `serial.flash` 的关系

**结论：分开的 job 模型，共享一把设备操作锁。**

| 维度 | `serial.flash`（现有） | `debug.*`（本设计） |
|---|---|---|
| 物理路径 | COM + esptool | USB 探针 + OpenOCD |
| 独占对象 | 串口会话（`withFlashSuspended`） | 探针 + 目标（`probeId` 占用） |
| 会话 | 挂起已有 serial 会话 | 新建 `debug` 会话 |
| 日志 | `source:"flash"` 写回同一缓冲区 | 独立 debug 会话日志 |
| 危险动作 | probe/plan/flash/erase（现状：无审批弹窗） | halt/resume/reset/load（本设计分级确认） |
| 错误族 | `flash/*` | `debug/*` |

**共享的只有“同一块板子不能同时被两个写者操作”这件事**：新增 `host/device-operation-lock.js`（L3），按 project 记一个在飞的“设备操作”：
- `serial.flash` 与 `debug` 的 R2/R3 进入前抢锁，抢不到时各自返回既有口径的 busy：flash 侧 `flash/port-busy`，debug 侧 `debug/busy`（details.holder 指明占用者）。
- `debug.open`、R0/R1 读动作不抢锁（只读不改变执行）；但 `debug.open` 会占探针，flash 不占探针，二者可以并存；真正冲突的是 **flash 在写/擦时，debug 的 halt/reset/load**。
- **不**把 debug 计划塞进 `serial.flash` 的 `PARAMETERS`，也**不**让 `withFlashSuspended` 认识调试参数。

---

## 5. MCP 工具面

### 5.1 取舍：1 个 action 型工具，而不是 4–6 个

| 方案 | 上下文成本 | 可用性 | 风险表达 | 结论 |
|---|---|---|---|---|
| 4–6 个工具（如 `debug_probes`/`debug_open`/`debug_read`/`debug_control`/`debug_close`） | 每个工具一条描述 + 一份 schema；按压缩后的量级约 +6–10 KB | 每个工具有独立 schema，参数类型最清晰 | 危险动作分散在多个工具，权限/确认难以按工具统一 | **不选**：预算吃不下，且调试域是“一个会话的连续动作”，拆开反而让 agent 在工具间丢失会话上下文。 |
| **1 个 action 型工具 `debug`**（选中） | 1 条描述（≤900 字符目标）+ 1 份合并 schema（约 2.5–3 KB JSON） | `action` 枚举自描述；会话 id 贯穿所有动作；与 `serial_flash` 的 action 风格一致 | 描述里明确“默认只读、R2/R3 需确认”；危险动词集中在一个工具，未来可按 action 收紧 | **选中**。 |
| 2 个工具（`debug` 只读 + `debug_control` 执行） | 约 +4–5 KB | 读写分离，权限可按工具分 | 多一条描述/一份 schema；MVP 价值不足以抵消预算 | 备选；若实测 agent 误用，再拆（动作面契约不变）。 |

**为什么不是“每个动作一个工具”**：12 个动作会变成 12 个工具，工具总数 24，描述/JSON 预算直接翻倍；而调试动作高度共享 `sessionId`/`project`/`action` 参数，合并成一个工具不会显著增加误用率，反而让“open → read/state → halt/resume → close”的流程在一个工具里连续可见。

### 5.2 工具 schema 与 action 映射

- 工具名：**`debug`**；`TOOL_NAMES` 追加在最后（第 13 个）；`MCP_SERVER_VERSION` → `0.4.0`。
- `inputSchema`：`withProject({ type:"object", additionalProperties:false, required:["action"], properties:{...} })`，`project` 仍是第一属性/第一必填。
- `action` 枚举：
  - Phase 1：`probes`、`open`、`close`、`state`、`registers`、`memory`、`read`；
  - Phase 2：`plan`、`halt`、`resume`、`reset`、`load`。
- 参数（合并 schema，按 action 条件必填）：

| 参数 | 类型 | 用于 | 说明 |
|---|---|---|---|
| `action` | string enum | 全部 | 见上。 |
| `probeId` | string | `open` | 来自 `probes`。 |
| `target` | string | `open` | profile id 或 `auto`。 |
| `control` | string enum | `open` | `readonly`（默认）/`full`。 |
| `name` | string | `open` | 0–40。 |
| `sessionId` | string | 除 `probes` 外 | 会话 id。 |
| `names` | string[] | `registers` | ≤32 个。 |
| `address` | string | `memory` | `0x...`/十进制。 |
| `length` | integer | `memory` | 1–4096。 |
| `encoding` | string enum | `memory` | `hex`/`base64`。 |
| `allowRunning` | boolean | `memory` | 默认 false。 |
| `cursor`/`maxBytes`/`maxLines`/`waitMs` | integer | `read` | 见 §4.3.7。 |
| `planAction` | string enum | `plan` | `reset`/`load`。 |
| `mode` | string enum | `plan`(reset)/`reset` | `halt`/`run`。 |
| `elfPath` | string | `plan`/`load` | 绝对路径。 |
| `run` | boolean | `plan`/`load` | 默认 true。 |
| `confirm` | boolean | `halt`/`resume` | 必须 true。 |
| `confirmToken` | string | `reset`/`load` | 来自 `plan`。 |
| `reason` | string | `halt`/`resume`/`reset`/`load` | 1–200。 |

- **映射**：`TOOL_ACTIONS` 不能把 1 个工具静态映射到 12 个动作；在 `rpcRequest` 里按 `toolName === "debug"` + `args.action` 查一张 `DEBUG_TOOL_ACTIONS` 表（值按索引取自 `ACTION_NAMES.DEBUG`，不写字面量）：`probes→debug.probes`、`memory→debug.memory.read`、其余同名加 `debug.` 前缀。`toolArgumentProblem` 负责跨字段规则（哪个 action 需要哪些字段），与动作层共用 `host/debug-parameters.js` 的 L0 表，避免第二份校验。
- **结果**：成功 `{ok:true, ...value}`（`mcpResult` 展开 `ok(value)`）；失败 `isError:true` + `{ok:false,error:{code,message,details?}}`。`debug` 不需要 `mcpResult` 的特例（不像 `serial_flash` 的裸结果）。
- **身份字段**：`project` 由 `rpcRequest` 映射为 `params.projectKey`；`projectKey`/`agent`/`scope` 一律从工具参数剥掉（现有逻辑，不改）。

### 5.3 描述长度与 JSON 预算

- 现有（压缩后）：12 个工具，最长描述 887 字符，`JSON.stringify(TOOLS)` = 11,791 字节；硬守卫：单条 ≤1200 字符，总 JSON ≤12 KB。
- 新增 `debug`：
  - 描述目标 **≤900 字符**（硬上限仍 ≤1200）；只写“一句话职责 + 默认只读/不隐式 halt + Phase 2 确认 + 错误族 + 一个最小示例”；完整 action 表、返回字段、错误码放进 `docs/MCP-TOOLS.md` 的新 `debug` 章节（与压缩纪律一致）。
  - 合并 schema 预估 **2.5–3.0 KB JSON**（15 个属性 + action 枚举 + 描述字符串）。
  - 总计预估 **14.3–14.8 KB**，超出现有 12 KB 守卫。
- **建议**：把 `test/mcp-face.test.mjs` 的总预算从 12 KB 调到 **16 KB**（单条 ≤1200 字符不变，目标 ≤900 字符不变），并在 `docs/MCP-TOOLS.md` 记录“12 → 13 个工具、总预算 16 KB”的理由（调试域新增 12 个 action，但只增加 1 个工具，已经是预算最优形态）。
- 如果 owner 坚持 12 KB：只能把 Phase 2 的 5 个 action 先不暴露（工具只含 Phase 1 的 7 个），并把 schema 压到约 2.2 KB；总 JSON 约 14 KB，**仍然超**——因此还需要继续压缩现有 12 条描述或把 `serial_raw_read` 等长描述再收短。**结论：12 KB 在加第 13 个工具后不现实，建议 16 KB。** 这一项需要评审/owner 在实现前定预算（不属于 §11.2 的 3 条产品决策）。

**工具描述草案（英文，约 780 字符）：**

> Debug an MCU through a debug probe (ST-Link first) using the Host-managed OpenOCD. Read-only by default: opening a session does not halt the target, registers and memory reads never halt it implicitly, and a running target returns debug/target-running. Actions: probes (list probes, toolchain and target profiles), open/close, state, registers, memory (address + length, max 4096 bytes), read (session transcript cursor). Phase 2 adds plan, halt, resume, reset, load: halt/resume need confirm:true and reason; reset/load need a plan token from plan and are human-only by default. load runs an ELF from RAM only and never writes flash. project is required. Errors use debug/* codes. Example: debug({project:"demo", action:"open", probeId:"stlink:usb:...", target:"auto"}) → {ok:true, session:{...}, target:{state:"running"}}.

（完整参数/返回/错误在 `docs/MCP-TOOLS.md`；描述只保留决策所需信息。）

---

## 6. 会话 / 日志 / 审计

### 6.1 会话建模：复用 `SessionRegistry`，新增 `debug` 种类

**结论：调试会话是一种 Host 会话，不是第二套会话容器。**

- `host/session-registry.js` 的 `SESSION_KINDS` 增加 `DEBUG: "debug"`；`host/serial-service.js:23` 的 `SESSION_TYPE_OF_KIND` 增加 `debug: "debug"`。
- 新增 `host/debug-session.js`（L2）：实现与 `SerialSession` 相同的会话契约：
  - `getInfo()`：`{id, probeId, probeType, target:{name,config,core,state,idcode,cpuid,dbgmcuIdcode,voltage}, control, openocdPid}`；
  - `getState()`：内部状态 `connecting|connected|error|disconnected`；
  - `getStats()`：行数/字节/丢弃数/命令数；
  - `getSnapshot()`：私有流的首帧；
  - `subscribe(listener)`：日志/状态帧；
  - `close()`：发 Tcl `shutdown`、杀子进程、释放探针占用；
  - 目标状态 `targetState` 是**会话的字段**，不是公开状态机的一部分（公开状态仍是 5 个，避免改冻结的 §3.4 表）。
- 新增 `host/debug-service.js`（L3）：创建/登记/关闭调试会话；持有 `ProbeCatalog`、探针占用表、`device-operation-lock`、`host-audit` 挂钩；把 `DebugSession` 注册进**同一个** `SessionRegistry`（组合根注入同一个实例）。
- **投影**：`SerialLogService.listSessions`（`host/serial-service.js:507`）增加一个 `sessionType === "debug"` 分支，复用 `#projectSession` 的 11 个冻结字段，端点字段为：
  ```json
  {
    "probeId": "stlink:usb:...",
    "probeType": "st-link",
    "target": { "name": "...", "config": "...", "core": "...", "state": "running", "idcode": "...", "voltage": 3.3 },
    "targetState": "running",
    "control": "readonly"
  }
  ```
  `kind` 字段（芯片分类）对调试会话统一为 `"unknown"`，不冒充串口分类；`transport` 不加（壳按 `sessionType` 分流）。
- **`sessions.close`**：`host/actions.js:891` 的处理器仍走 `services.sessions.close`；在 `SerialLogService.close` 的第一跳按 `registry.get(id,{scope}).kind` 分派：`debug` → `debugService.close(id,{scope})`。这是会话种类漏斗上的**一个分支**，不是每个调用点加谓词；`drainSessions` 关停时直接调 `entry.session.close()`，DebugSession 自己完成 OpenOCD 收尾。
- **`sessions.rename`**：注册表改名即可用；`sessions.activate` 也照常（活动会话表是 project 级）。
- **串口/SSH 动作的会话种类边界（实现时必须一起改）**：`host/actions.js:223` 的 `sessionOf` 目前把“非 ssh”一律交给 `service.getSession`，而 `getSession` 只按 id 从注册表取；调试会话进注册表后，`serial.read`/`serial.snapshot`/`serial.write` 会误拿到调试会话。实现时把 `getSession` 收紧为 `registry.sessionOfKind(id, SESSION_KINDS.SERIAL, {scope})`（或让 `sessionOf` 按 `sessionType` 显式分派），保证 `serial.*` 只拿串口、`ssh.*` 只拿 SSH、`debug.*` 只拿调试；这是会话种类扩展点里最容易漏的一条。
- **`sessions.retry`**：MVP 对 `debug` 会话返回 `session/validation-failed`（只对 error 态串口会话有效）；重新 attach 用 `debug.open`。
- **会话 id**：`debug-1`、`debug-2`…（`debugService` 自己的 id factory + `registry.uniqueId`）；兜底名 `${probeName} #n`（`registry.nextFallbackName("debug", probeBase)`）。

### 6.2 事件

- **不新增事件名**（15 个冻结）。调试会话复用：
  - `session.opening` / `session.opened`：open 受理/OpenOCD 就绪；
  - `session.state`：目标状态变化（halt/resume/reset）由 `DebugService` 在自己的迁移点发，data 带完整 `session` 投影与 `cause:"debug:halt"` 等；
  - `session.error`：探针丢失/子进程退出/操作失败；
  - `session.closed`：关闭；
  - `sessions.reset`：首帧快照包含调试会话（`listSessions` 已包含）。
- **不使用 `session.presence`**：presence 是串口的 online/offline/ambiguous/suspended 语义；调试的目标状态用投影里的 `targetState` 表达，避免把“目标 halted”混成“设备离线”。
- 事件由服务发，动作层不补发（§4.5 同源纪律）。

### 6.3 日志

- **归档位置/格式不变**：`logs/<projectKey sha256 前 16 位>/<sessionId>/`；`meta.json` 的 `kind:"debug"`；`lines.ndjson` 一行 `{"t":毫秒,"s":"sys","x":"[openocd] ...\n"}`。
- **不扩展 `LOG_RECORD_KINDS`**（冻结 `rx|tx|flash|sys`）：在 `host/log-archive.js:256` 的 `recordKindOf` 增加一条映射 `line.source === "debug" → "sys"`；会话行模型里用 `source:"debug"` 区分 OpenOCD 输出，归档后用 `s:"sys"` 表示“系统/工具输出”。旧查看器把 `sys` 当系统行显示，不会崩；新界面可按文本前缀 `[openocd]` 或会话 `kind` 再细分。
- **不开 raw 管线**：`openSession` 增加 `raw:false` 选项（默认 true，保持串口行为），调试会话跳过 `raw.bin`；`serial_raw_read` 对调试会话不适用（返回 `logs/raw-unavailable` 即可）。
- **实时日志**：`DebugSession` 用 `LogRingBuffer`（L0）做有界缓冲（建议 2000 行/1 MiB，可配）；`subscribe` 帧形状沿用私有快通道的 `ready/snapshot/output/error`。由于它是“会话的私有日志流”，建议新增 `DEBUG_LOG_STREAM_PATH` 到 `host/stream-paths.js` 并注册到 `app/main.mjs`（与 `/serialLog/stream` 同构），**不复用**串口流的路径，避免 `stream.js` 的串口回压/统计语义被调试会话污染。该流不进事件面、不进 MCP 响应、不开“全量日志”连接（与既有私有快通道纪律一致）。
- **已关闭会话**：用 `logs.sessions` 列出、`logs.read` 按字节分页读；与串口归档共用同一套保留期/容量治理。
- **宿主路径纪律**：OpenOCD 的输出可能带 scripts/exe/ELF 的宿主绝对路径。`debug.read` 对 `client.kind === "mcp"` 的响应把绝对路径替换成 `<host-path>`（与 raw log 默认响应不含宿主路径的纪律一致）；`shell`/`cli` 保留原文，便于本机排查。`debug.probes` 的 `tools.openocd.path` 同理（§4.3.1）。
- **日志失败隔离**：归档打开/写入失败只让“落盘不可用”，不影响调试会话与实时日志（与 `SerialSession.notePersistFailure` 同型）。

### 6.4 审计

- **落哪里**：`host-audit.json`（`host/host-audit.js:270` `HostAuditLog`，0600 + 环形 2000 条），`recordBestEffort`；写失败不改变动作结果。
- **哪些动作**：
  - `debug.open`、`debug.close`、`debug.registers`、`debug.memory.read`、`debug.halt`、`debug.resume`、`debug.reset`、`debug.load` 全落；
  - `debug.probes`、`debug.state`、`debug.read` 不落（发现/轮询，避免刷屏）；`debug.probes` 的“工具缺失”由动作返回值表达，不写审计；
  - R3 的 `debug.plan` 不单独落审计（它没有改变目标）；token 的签发/消费在调试会话日志里留事件行，最终以执行动作的审计行为准。
- **字段**（沿用 `HOST_AUDIT_FIELDS`）：
  - `at`、`actor`（`human|agent`，由 `client.kind` 经 `originForChannel` 推出）、`clientKind`、`clientPid`、`clientName`；
  - `sessionId`、`sessionType:"debug"`、`project`（令牌作用域）；
  - `action`（`debug.*`）、`outcome`（`succeeded|failed|blocked|abandoned`）、`code`（失败码或 null）；
  - `details`（白名单）：新增 **`probe`、`target`、`address`、`bytes`、`mode`**；复用已有 `reason`。
- **绝不进审计**：内存内容、寄存器值、ELF 路径/内容、token、OpenOCD 完整命令行（如果以后要记命令，只记长度+摘要，沿用 `hostAuditCommandDigest` 的做法）。
- **“谁、什么探针、什么目标、什么动作”** 的答案：`actor/clientKind/clientName` + `details.probe` + `details.target` + `action` + `outcome`；`sessionId` 把同一调试会话的多条动作串起来。
- **审计失败**：只记主机日志，不把动作翻成失败（`recordBestEffort` 约定）。

---

## 7. 安全分级

### 7.1 风险分级表

| 级别 | 动作 | 改变目标状态？ | 默认 | 确认 | 审计 |
|---|---|---|---|---|---|
| **R0 只读发现** | `debug.probes`、`debug.state`、`debug.read`、`debug.plan`（只读文件/目标信息） | 否 | 允许 | 无 | 不落（plan 结果进调试日志） |
| **R1 只读调试 / 会话** | `debug.open`、`debug.close`、`debug.registers`、`debug.memory.read` | 读寄存器/内存需要目标已 halted；attach 不主动 halt；close 结束调试 | 允许（但 attach 可能受 `init` 副作用影响，见 §4.3.2） | 无（`open` 的 `control:"full"` 是后续能力的显式选择） | **全落** |
| **R2 执行控制** | `debug.halt`、`debug.resume` | 是（停/跑） | 会话必须 `control:"full"` | `confirm:true` + `reason` | 全落 |
| **R3 破坏性/外部可见** | `debug.reset`、`debug.load`、未来 `debug.memory.write` | 是（复位/运行新程序/写内存） | 会话必须 `control:"full"`；MVP **human-only** | `debug.plan` 的 token + `reason` | 全落 |
| **R4 Flash 类** | 不在本设计内（`serial.flash` 现有） | 是（写 Flash/擦除） | 现有口径 | 现有口径 | 现有口径 |

- **R3 的 human-only 是 MVP 策略**：`client.kind === "shell"` 才能执行 `reset/load`；`mcp`/`cli` 返回 `debug/human-only`，但可以调用 `debug.plan` 准备计划。这样 Agent 能“把计划做好、把风险讲清”，但最后一下由人按。若 owner 认为可以放开，改为“agent 凭 plan token 执行”只需改一处策略判断（开放问题 §11.2）。
- **`debug.open` 的例外条款**：`open` 本身是 R1（不主动 halt/reset），但如果所选目标配置的 `init` 无法避免 halt（§4.3.2、§9.2 的 spike 判据），那么该配置上的 `open` 事实上带有 R2 副作用：必须先取得 owner 对“允许瞬时 halt/可能改变运行状态”的明确授权，且返回里必须如实标注 `openocd.attachHalted:true`。这不是默认行为，也不是可以静默接受的副作用。
- **`debug.memory.write` 不在 MVP 动作表里**：它的风险与 R3 同级；等 ELF load 的写路径稳定后再评估，避免提前扩大动作面。

### 7.2 确认机制（R2/R3）

**R2（halt/resume）——显式确认：**
- 请求必须带 `confirm:true` 与 `reason`（1–200 字符）；缺任一 → `debug/confirmation-required`。
- 会话必须 `control:"full"`；否则 `debug/control-not-authorized`。
- 动作返回 `state` 前后变化；审计记录 `reason`。
- 幂等：已经 halted 再 halt 返回成功 + `alreadyHalted:true`，不重复发命令。

**R3（reset/load）——计划 + 一次性 token：**
1. `debug.plan` 生成 `planId`、可读计划、`confirmToken`、`expiresAt`（TTL 建议 120 s）。
2. token 是随机 32 字节 base64url；Host 只存 **hash**，绑定：
   `{action, planAction, sessionId, projectKey(令牌作用域), clientKind, paramsDigest, planId}`。
3. 执行动作必须带 `confirmToken` + `reason`；Host 校验：存在、未过期、未使用、action/参数/会话/作用域/clientKind 全部匹配；消费后立即失效。
4. 会话关闭、目标状态变化（如从 halted 变 running）、plan 被新 plan 覆盖时，旧 token 失效。
5. token **不是授权**：作用域仍只由调用方令牌决定（K3）；token 只是“这次操作被计划过、被同意过”的一次性凭据。token 不进审计/日志/响应以外的任何地方（响应里只回给调用方）。
6. 失败统一 `debug/confirmation-required` 或 `debug/plan-invalid`；不新造“token 错误”第二套码。

**为什么 R3 不只用 `confirm:true`**：reset/load 的破坏性与不可逆性远高于 halt/resume；计划步骤让人/Agent 先看到“要写哪些段、入口在哪、是否 RAM-only”，并给 UI 一个可展示、可取消的确认窗口。这也是对“目标可能正在跑生产固件”的保护：**默认只读；halt 需明确授权；reset/load 需计划+确认+（MVP）人类执行**。

### 7.3 生产固件的保护

1. **默认只读**：`debug.open` 默认 `control:"readonly"`；只读会话不能 halt/reset/load。
2. **不隐式 halt**：`registers`/`memory.read` 在目标 running 时返回 `debug/target-running`，**绝不**为了读而先 halt；`memory.read` 的 `allowRunning:true` 也只做后台 AP 读，不 halt。
3. **attach 的副作用要如实报告**：`init` 是否改变目标状态必须由 spike/验收确认；返回 `target.state` 与 `openocd.attachHalted`；验收以“状态不变”为通过条件（§9.2）。
4. **没有 owner 授权，不在可能运行生产固件的目标上执行 `debug.open`/`debug.halt`/`debug.reset`/`debug.load`**；文档与工具描述都写明。
5. **不自动 resume、不自动重启**：OpenOCD 崩溃/探针拔出时，目标保持硬件当前状态；自动 resume 可能让未知固件继续跑，自动重启会重新 examine——两者都可能造成不可预期行为。
6. **R3 human-only（MVP）**：Agent 可以计划，不能执行 reset/load。
7. **RAM-only load**：所有 `PT_LOAD` 段必须在目标 profile 的 RAM 范围内；任何 Flash/外设/未知地址 → `debug/load-rejected`，**在执行前拒绝**，不写任何字节。
8. **不碰 Flash 控制器**：不调用 OpenOCD 的 `flash write_image`/`program`/`erase`；动作面没有对应动作；即使未来做烧录，也另开 job 模型。

### 7.4 探针独占与拔出恢复

- **独占**：`probeId` 是占用键；同一探针同时只能有一个调试会话。第二个 `debug.open` → `debug/probe-busy`。不同探针可以并行（不同 OpenOCD 进程）。
- **与外部程序冲突**：ST-Link 被 STM32CubeProgrammer/ST-Link Utility 占用时，OpenOCD 报 USB busy；映射 `debug/probe-busy`，details 给关闭外部程序的引导。
- **拔出**：OpenOCD 报 USB 错误/退出 → `debug/probe-lost`；会话 `error`；已缓冲日志仍可读；`debug.close` 清理；**不自动重连**（重新插拔后由用户/Agent 显式 `debug.open`）。
- **Host 崩溃残留**：不自动杀未知 `openocd.exe`；下次打开报 busy，提示检查/重新插拔。这是有意的保守选择（避免误杀用户自己的 OpenOCD）。

### 7.5 边界与限额

| 项 | 限额 | 理由 |
|---|---|---|
| 内存读单次 | ≤4096 字节 | 防一次搬空目标/大响应；分页由调用方循环。 |
| 内存读每会话 | 建议 ≤1 MiB/分钟、≤64 MiB/会话 | 防高速轮询；超限 `debug/busy`/`debug/operation-failed`（details 说明）。具体阈值实现时定。 |
| 寄存器名 | ≤32 个/次 | 响应有界。 |
| 调试日志读 | ≤64 KiB/次 | 与 `serial.read` 同量级。 |
| ELF | ≤8 MiB；段数 ≤64 | RAM 通常远小于此；超限 `debug/load-rejected`。 |
| 同时调试会话 | 建议 ≤4（可配） | 每个会话一个 OpenOCD 进程；防止资源耗尽。 |
| 同时设备操作 | 每 project 1 个（flash 或 debug R2/R3） | §4.5 的设备操作锁。 |
| R3 token | TTL 120 s，单次 | 防重放/误用。 |

---

## 8. Windows 工具与驱动

### 8.1 本机事实（只读核对）

- **ST-Link**：`USB\VID_0483&PID_3748\6&61C3BDB&0&11`，`Status=OK`，`Class=USBDevice`，`Service=WinUSB`，驱动 `2.2.0.0`（STMicroelectronics，`oem28.inf`）。这说明探针当前绑定 WinUSB，OpenOCD 的 libusb 后端有希望直接使用；但仍需 spike 实测 `openocd -f interface/stlink.cfg -c "init; shutdown"`（**该命令会连接探针；本卡不执行，实施/验收时在 owner 授权下做**）。
- **OpenOCD**：WSL 与 Windows PATH 都没有；`winget` 可搜索到 `xpack-dev-tools.openocd-xpack 0.12.0-7`。
- **GDB**：只有 mingw64 `gdb.exe`（x86_64），**不是 ARM GDB**；没有 `arm-none-eabi-gdb`。因此本设计不使用 GDB。
- **WSL**：无 USB 直通；调试必须在 Windows 侧的 Host 进程里跑。

### 8.2 OpenOCD 发现顺序（Host 侧，Windows）

1. **显式配置**：环境变量 `SKYLIGHT_OPENOCD`（绝对路径）或设置项 `debug.openocdPath`；校验文件存在、可执行、`--version` 可解析。
2. **PATH**：`where.exe openocd.exe`（用 `execFile` 调 `where.exe`，不经过 shell）。
3. **winget/xpack 包目录**：`%LOCALAPPDATA%\Microsoft\WinGet\Packages\xpack-dev-tools.openocd-xpack_*\**\bin\openocd.exe`（glob；按版本排序取最新）。
4. **常见目录**：`%ProgramFiles%\OpenOCD*`、`%ProgramFiles(x86)%\OpenOCD*`、`C:\xpack-openocd\**\bin\openocd.exe`。
5. **找不到**：`debug.probes` 返回 `tools.openocd.available:false` + 安装引导；`debug.open` 返回 `debug/tool-missing`。**Host 不运行 winget、不下载、不解压**。

**scripts 目录**：优先 `config.openocdScriptsPath`；否则从 exe 相对推导（`../share/openocd/scripts`、`share/openocd/scripts`、xpack 的 `share/openocd/scripts`）；校验 `interface/stlink.cfg` 与目标 cfg 存在；缺失 → `debug/config-missing`。

**版本**：最低 **0.12.0**（xpack 0.12.0-7 是当前可用的最近版本）；`openocd --version` 解析失败或低于最低版本 → `debug/tool-missing`（details 说明最低版本）。不在 MVP 捆绑 OpenOCD（GPLv2 分发义务、体积、升级责任）；是否内置是 owner 决策（§11.2）。

### 8.3 ST-Link 驱动

- OpenOCD 的 ST-Link 驱动走 libusb；Windows 上要求探针绑定 **WinUSB**（或 libusbK）。本机当前已是 WinUSB（§8.1），这是最有利的状态。
- 如果 OpenOCD 报 `LIBUSB_ERROR_NOT_FOUND`/`ACCESS`/`BUSY`：
  1. 关闭 STM32CubeProgrammer、ST-Link Utility、IDE 的调试会话（它们会独占探针）；
  2. 重新插拔探针；
  3. 仍失败时，才考虑用 Zadig 把探针绑定为 WinUSB——这是**人工/管理员动作**，Host 不自动做；文档给步骤与风险（改绑后 ST 官方工具可能看不到探针）。
- ST-Link 固件过旧可能导致 OpenOCD 报错；引导用户用 ST 官方工具升级固件（同样是人工动作）。
- 驱动绑定查询可用只读 PnP（`DEVPKEY_Device_Service`/`DriverVersion`），`debug.probes` 可在 `driver` 字段报告 `winusb|stlink|unknown`；不自动改绑。

### 8.4 GDB、路径与权限

- **GDB 不使用**：mingw `gdb.exe` 不是 ARM 目标；如果未来需要符号级调试，安装 `arm-none-eabi-gdb`（xpack）另开卡；不要把它塞进 MVP。
- **路径**：所有 OpenOCD/scripts/ELF 路径用绝对 Windows 路径；`spawn(command, args, {shell:false, windowsHide:true})`，不经过 `cmd.exe`；避免 `PATHEXT` 歧义；`where.exe` 只用于发现。
- **权限**：Host 以当前用户运行；WinUSB 探针不需要管理员；驱动安装/改绑需要管理员（人工）；不要在 `Program Files` 下写文件；日志/审计都在 Skylight 数据目录。
- **防火墙**：Tcl RPC 只绑 `127.0.0.1`；若 Windows 弹出防火墙提示，只允许专用/回环，不给公网。

### 8.5 WSL 与 Windows 的进程边界

- 明窗 Host 是 **Windows 进程**；OpenOCD 是它的子进程。WSL 里的 Agent/CLI 通过 `127.0.0.1` 的动作面访问 Host，不直接碰 USB。
- 不要在 WSL 里启动 OpenOCD 去连 ST-Link：WSL 默认没有 USB 直通；`usbipd` 是额外的系统改造，不在 MVP。
- 如果 Host 本身跑在 WSL（非产品目标），`debug.probes` 应返回 `probeCatalog.available:false` 或空列表，并在 `tools` 里说明“debug requires the Windows Host”；不要尝试假装能看到探针。
- 本机事实：WSL 没有 OpenOCD；Windows 也没有——所以 MVP 的第一件事是“工具发现/引导”，不是假设工具存在。

### 8.6 无工具时的引导安装

`debug.probes` 的 `tools.openocd` 在缺失时返回：

```json
{
  "available": false,
  "minVersion": "0.12.0",
  "install": {
    "winget": "xpack-dev-tools.openocd-xpack",
    "note": "Install on Windows as the same user, then re-run debug.probes. The Host never installs tools itself."
  }
}
```

- 人类可执行 `winget install --id xpack-dev-tools.openocd-xpack`（本机 winget 可见该包；实际包名/版本以运行时搜索结果为准）。
- 也可用官方 OpenOCD Windows 包或 xpack 压缩包，解压后把 `bin\openocd.exe` 配到 `SKYLIGHT_OPENOCD`。
- Host 只报告，不执行安装；Agent 不得把“引导”当成“自动安装”的理由。

---

## 9. 验证方案

### 9.1 总则（owner 授权红线）

- **本卡不执行任何探针操作**；以下实机验收全部是**实现之后**的动作。
- **没有 owner 的书面授权，不得 halt 正在运行的目标，也不得 attach 到可能运行生产固件的目标**。授权必须明确：哪块板、什么固件、哪个时间窗、允许 halt/reset/load 中的哪些动作。
- 实机验收只用**开发板 + 已知非生产固件**；不在生产固件上做任何 halt/reset/load 试验。
- 任何“只读”验收如果必须 halt 才能读寄存器，也属于需要授权的操作；没有授权时只做不改变目标状态的子集（`probes`、`open` 前后状态、`state`、`read`、目标已 halted 时的读）。
- 验收过程中出现非预期 reset/halt、电压异常、探针丢失、OpenOCD 报错，立即停止并保留日志/审计，不继续尝试。

### 9.2 Phase 1 验收

| ID | 前置 | 操作 | 通过判据 |
|---|---|---|---|
| P1-U1 | 无 OpenOCD | `debug.probes` | 成功返回 `tools.openocd.available:false` + 安装引导；不抛异常、不尝试安装。 |
| P1-U2 | 假 process runner / 假 RPC | 单元测试 spawn 参数、端口分配重试、Tcl 解析、错误映射、参数校验、审计写入、会话投影 | 全部通过；不需要真硬件。 |
| P1-L1 | 探针插好、无目标配置也能枚举 | `debug.probes` | 列出 ST-Link（`0483:3748`），`status:"ok"`，`probeId` 稳定；不认领探针接口。 |
| P1-L2 | owner 授权；目标当前 running（开发固件，LED 在闪） | `debug.open`（`target:"auto"`）→ `debug.state` ×2 | `open` 成功；`target.state` 仍为 `running`；LED 不中断；两次 `state` 一致；若 `init` 导致 halted，本项失败并记录为“该配置不支持无副作用 attach”。 |
| P1-L3 | 同上 | `debug.registers` | 返回 `debug/target-running`；目标仍 running；**没有**隐式 halt。 |
| P1-L4 | owner 授权 halt | `debug.open(control:"full")` → `debug.halt(confirm:true, reason:"acceptance")` → `debug.registers` ×2 → `debug.resume` | halt 后 `state:"halted"`；两次寄存器值相同（PC/SP 等稳定）；resume 后 `state:"running"`；审计有 halt/resume 两行。 |
| P1-L5 | 目标 halted（或 owner 授权 halt） | `debug.memory.read` 读已知地址（如向量表/DBGMCU ID），length 在限内 | 返回 hex 字节；地址/长度/结果进审计；内容不写审计；超 4096 → `session/validation-failed`。 |
| P1-L6 | 会话打开 | `debug.read` | 返回 OpenOCD 启动/命令日志行与 `nextCursor`；归档目录出现 `meta.kind:"debug"`、`lines.ndjson` 的 `s:"sys"`。 |
| P1-L7 | 会话打开 | 拔掉探针 | `debug.state`/后续动作返回 `debug/probe-lost`；会话 `error`；不自动重启；`debug.close` 可清理；重新插拔后可重新 `debug.open`。 |
| P1-L8 | 两个 `debug.open` 同探针 | 第二次 | `debug/probe-busy`；第一个会话不受影响。 |
| P1-L9 | `sessions.list` / `sessions.close` | 调试会话出现在列表；用 `sessions.close` 关闭 | 投影含 `sessionType:"debug"`、`probeId/target/targetState`；关闭后 OpenOCD 进程退出、探针释放。 |
| P1-L10 | 审计检查 | 读 `host-audit.json` | open/close/registers/memory.read/halt/resume 有行；含 actor/probe/target/action/outcome；**不含**内存/寄存器值、ELF 路径、token。 |

**“halt 后寄存器不变”** 的准确含义：halt 后连续两次 `debug.registers`（中间不执行任何改变寄存器的命令）读到相同的 PC/SP/xPSR/通用寄存器值；这不是“halt 本身不改变寄存器”（halt 会停住 CPU，但不会改写通用寄存器）。验收记录要写清“在同一 halted 状态下两次读取一致”。

### 9.3 Phase 2 验收

| ID | 前置 | 操作 | 通过判据 |
|---|---|---|---|
| P2-1 | 会话 `control:"full"` | `debug.plan`（reset/load）→ 检查 token 过期/复用/参数不符 | 过期/复用/换 action/换 session 均 `debug/confirmation-required` 或 `debug/plan-invalid`；计划内容可读。 |
| P2-2 | MCP/CLI 客户端 | `debug.reset`/`debug.load` | 默认返回 `debug/human-only`；计划仍可生成。 |
| P2-3 | shell + 有效 token | `debug.reset(mode:"halt")` / `mode:"run"` | 复位后分别 `halted`/`running`；审计有行。 |
| P2-4 | 已知 LED/UART 的 ELF，RAM-only 段 | `debug.plan(load)` → `debug.load(run:true)` | ELF 段全部在 RAM 范围内；load 后 LED 闪烁或串口打印已知字符串；`entry`/段信息与计划一致；不写 Flash。 |
| P2-5 | 构造一个含 Flash 段（如 `0x08000000`）的 ELF | `debug.plan(load)` / `debug.load` | `debug/load-rejected`（`outside-ram`）；目标未被写入；审计记录失败原因。 |
| P2-6 | 构造超大/损坏 ELF | 同上 | `debug/load-rejected`（`too-large`/`bad-elf`）；不执行。 |
| P2-7 | flash 注意力 | `serial.flash` 与 `debug.halt/reset/load` 并发 | 设备操作锁生效：后到者返回 busy（flash 侧 `flash/port-busy`，debug 侧 `debug/busy`）；先到者完成。 |
| P2-8 | 关闭/清理 | `debug.close` / Host 关停 | OpenOCD 进程退出、探针释放、无孤儿进程；再次 `debug.open` 成功。 |
| P2-9 | 生产固件保护 | 目标 running、`control:"readonly"` | halt/reset/load 全部 `debug/control-not-authorized`；没有隐式 halt。 |

### 9.4 实现前的 spike（必须先做，不属于本卡）

1. **Tcl RPC 帧格式**：用选定的 xpack OpenOCD 0.12.0-7 起一个无目标/假目标配置，抓 `version`、`targets`、`cortex_m dhcsr`、`reg read`、`read_memory`、`adapter voltage` 的真实返回；确认 0x1A 终止符与错误格式。
2. **attach 副作用**：在一块已知 running 的开发板上，`openocd -f interface/stlink.cfg -f target/cortex_m.cfg -c "init"` 前后读 DHCSR，确认是否 halt。
3. **探针选择**：单探针/多探针、`adapter serial`/`adapter usb location` 的可用性；与 Windows PnP 的 `probeId` 对齐。
4. **ELF 解析/校验**：用真实 ARM ELF 验证 PT_LOAD 段、entry、RAM 范围表。
5. **日志/归档**：确认 `openSession({kind:"debug", raw:false})` 与 `recordKindOf` 的 `debug→sys` 映射不影响现有串口测试。

### 9.5 停止条件

- 目标出现非预期复位、halt、电压异常、探针丢失；
- OpenOCD 输出包含 `LIBUSB_ERROR`、`not halted`、`target not examined` 等无法归一的错误；
- 审计/日志写入失败且无法解释；
- 任何“本来应该是只读”的动作改变了目标状态。
出现以上任一情况：停止后续动作，保留会话日志/审计，向 owner 报告；不要在未排查前反复重试。

---

## 10. 演进路线

### 10.1 阶段

| 阶段 | 内容 | 出口条件 |
|---|---|---|
| **Phase 0（本卡）** | 设计 + spike 清单 | 本文评审通过；owner 对开放问题给出决定。 |
| **Phase 1** | 探针目录、OpenOCD 子进程、Tcl RPC 适配器、`debug` 会话/注册表/日志/审计、7 个只读动作、1 个 MCP 工具、最小面板入口（另卡） | §9.2 全绿；无 P0/P1。 |
| **Phase 2** | `plan/halt/resume/reset/load`、确认 token、RAM-only 校验、设备操作锁、§9.3 验收 | §9.3 全绿；R3 human-only 决策落地。 |
| **Phase 2.5** | 断点/单步/`memory.write`（R3）、断点资源管理 | 目标特定测试通过；owner 批准。 |
| **Phase 3** | 探针/目标扩展、FPGA/Zynq 独立后端、烧录 job 模型（另开） | 各自单独设计/验收。 |

### 10.2 探针/目标扩展

| 目标 | 接入方式 | 备注 |
|---|---|---|
| J-Link | OpenOCD `interface/jlink.cfg` + 探针目录表 | 需要 J-Link 驱动/固件；`adapter serial` 选择。 |
| CMSIS-DAP | `interface/cmsis-dap.cfg` | 很多板载 DAP 没有唯一序列号，用 USB location；多探针选择要谨慎。 |
| RP2040 | OpenOCD `target/rp2040.cfg` | RAM load/复位语义与 STM32 不同；`DebugTargetProfile` 加 RAM 范围与 entry 规则。 |
| STM32 其他家族 | `target/stm32f4x.cfg`、`stm32g4x`、`stm32l4x`、`stm32h7x`… + profile 表 | profile 表只放“RAM 范围/复位语义/身份读取地址”，不写业务。 |
| FPGA JTAG / openFPGALoader | **独立后端**（不是 OpenOCD debug 会话） | 位流加载、器件链、不同错误语义；动作族可能是 `fpga.*`，不塞进 `debug.*`。 |
| Zynq XSCT | **独立后端**（Xilinx 工具链，Tcl） | JTAG/MPSoC/PS 核；与 OpenOCD 目标模型不同；另卡设计。 |
| ESP32 JTAG | OpenOCD `interface/ftdi/...` 或内置 USB-JTAG | 与现有 `serial.flash` 并存；不要混用 esptool 与 OpenOCD 同时操作同一芯片。 |

**抽象建议：**
- `host/debug-targets.js`（L0）：目标 profile 数据（id、OpenOCD target cfg、RAM 范围、身份读取地址、reset 语义、能力 `read/write/load`）。
- `host/probe-catalog.js`（L1）：探针枚举（Windows PnP + 未来其他 OS），输出统一的 `probeId/type/interfaceConfig/serial/location`。
- `host/openocd-rpc.js`（L1）：控制面；不绑定具体探针/目标。
- `host/debug-session.js`（L2）+ `host/debug-service.js`（L3）：会话与编排。
- 新后端（XSCT/openFPGALoader）实现同一套 `DebugBackend` 接口（open/close/state/registers/memory/halt/resume/reset/load），动作面与 MCP 面不变；如果语义差异太大（FPGA 没有寄存器/内存），另开动作族，不硬套。

### 10.3 明确放后面

- 写 Flash/QSPI/OTP/选项字节/解锁/读保护/量产烧录；
- 断点/单步/watch/符号/RTOS 感知；
- SWO/ETM/trace；
- GDB MI/ARM GDB 集成；
- 多探针并发之外的复杂拓扑（多核 AMP/SMP、FPGA+MCU 混合）；
- 跨平台（Linux/macOS 探针驱动）。

---

## 11. 风险与开放问题

### 11.1 风险表

| 风险 | 影响 | 缓解 |
|---|---|---|
| `init`/examine 可能改变目标状态 | 违反“默认只读”，生产固件风险 | spike 先测；验收以状态不变为准；返回 `attachHalted`；无法避免时该配置不提供只读 attach，必须 owner 授权。 |
| Tcl RPC 帧格式/返回值与版本相关 | 适配器解析脆弱 | spike 抓真实返回；适配器隔离；telnet 仅排障；错误归一化到 `debug/*`。 |
| Windows 驱动/外部程序占用探针 | 无法 attach | WinUSB 现状良好；报 `debug/probe-busy` + 引导；不自动改驱动。 |
| 多探针选择 | 选错目标 | `probeId` 稳定标识；无序列号时 `debug/target-ambiguous`，不猜。 |
| Host 崩溃留下孤儿 OpenOCD | 探针被占 | 不自动杀未知进程；下次报 busy + 引导；Phase 3 可加 pid 记录/清理策略（需 owner 同意）。 |
| ELF 校验漏洞导致写 Flash | 严重 | 只允许 RAM 段；执行前重算 SHA-256/段地址；未知 profile 拒绝；单元测试覆盖恶意 ELF。 |
| 会话种类接入横切（listSessions/close/state 表） | 回归 | 按扩展点增量改；守卫测试；Phase 1 只加一个投影分支和 close 分派。 |
| 工具预算超 12 KB | 无法合入 MCP | 1 个 action 工具 + 文档拆分 + 建议 16 KB；owner 决策。 |
| OpenOCD GPLv2 分发 | 法律/维护 | MVP 不内置；用户安装；内置另评估。 |
| 没有 ARM GDB | 断点/符号能力缺失 | MVP 不需要；未来另装 xpack ARM GDB，不改变动作契约。 |
| 设备操作锁与 flash 的竞态 | 同时写/复位 | project 级锁 + 两侧 busy 码；验收 P2-7。 |

### 11.2 需要 owner 决策的开放问题（3 条）

1. **R3 执行权限**：`reset`/`load` 在 MVP 是否只允许人类（`client.kind:"shell"`）执行，还是允许 Agent 凭 `debug.plan` 的 token 执行？建议 MVP 人类专用，Phase 2.5 再评估放开。
2. **首块 STM32 板的具体型号/家族与 RAM 范围**：Phase 2 的 `load` 需要目标 profile（如 `stm32f1x` 的 RAM 起止、entry 规则）；请 owner 指定板子/芯片，否则 Phase 2 只能停在“通用 Cortex-M + 只读”。
3. **OpenOCD 分发方式**：随包内置（要处理 GPLv2 义务、体积、升级）还是要求用户用 winget/xpack 外部安装、Host 只发现并引导？建议 MVP 外部安装，之后再评估内置。

---

## 12. 契约对齐自检

### 12.1 逐项对照（设计 → 现有机制）

| 设计项 | 现有机制 | 对齐结论 |
|---|---|---|
| `debug.*` 动作名 | `host/protocol.js:74` `ACTION_NAMES`、`:120` `ACTION_LIST`；`host/actions.js:705` `BOUND`、`:719` `ACTION_PARAMS`、`:726` `HANDLER_NAMES` | 新增 `DEBUG` 族与 `ROWS_DEBUG`；名字不在 `actions.js` 写字面量；G4 计数 41 → 53。 |
| 参数校验 | `host/actions.js` 参数表（返回问题描述或 null）；`VALIDATION_FAILED_CODE`（`protocol.js:192`） | 每个动作一张 `P_DEBUG_*` 表；字段规则与 MCP 共用 `host/debug-parameters.js`；参数错只回 `session/validation-failed`。 |
| 鉴权/作用域 | `dispatch` ①–⑤（`actions.js:1953`）；`clientRegistry.authorize`；K3 | 调试动作不新开授权路径；`control`/`confirmToken` 不是作用域；mcp ⑤b 继续要求项目级令牌 + 匹配 `projectKey` 提示。 |
| 成功形状 | `ok(value)`（`actions.js:176`） | 统一 `{ok:true, value:{...}}`；不复制 `serial.flash` 的裸结果特例。 |
| 失败形状 | `failure()`（`operation-result.js:133`）、`serviceFailure()`（`actions.js:181`）、`serviceErrorCode()`（`:150`）、`errorDetails()`（`:105`） | 调试动作只挑 fallback；不写第二套前缀表/不写 `startsWith`。 |
| 错误码族 | `SERVICE_ERROR_PREFIXES`（`:25`）、`ERROR_CODE_FAMILIES`（`:50`） | 加 `debug/` 前缀与 `debug` 族；所有新码都落族内；MCP `ERROR_CODE_MAP` 不加项（原样透传）。 |
| 会话投影 | `sessionInfo/sessionState/sessionStats/snapshotOf`（`operation-result.js:162-179`）；`SerialLogService.listSessions`/`#projectSession` | DebugSession 实现同名方法；投影复用 11 个冻结字段 + debug 端点；注册表查询一律带 `{scope}`。 |
| 会话种类 | `SESSION_KINDS`（`session-registry.js:16`）；`session-state.js:10` `INTERNAL_STATES`、`:15` `STATE_TABLE`；`actions.js:223` `sessionOf` | 加 `DEBUG`；加 `debug` 内部状态映射（`connecting/connected/error/disconnected`）；公开状态仍是 5 个；**`getSession`/`sessionOf` 收紧为按 kind 取会话**，防止 `serial.*` 误读调试会话。 |
| 事件 | `HostEvents.publish`；`EVENT_NAMES`（`protocol.js:127`） | 不加事件名；只发 opening/opened/state/error/closed；动作层不发迁移事件。 |
| 审计 | `HOST_AUDIT_FIELDS`（`host-audit.js:31`）、`AUDITED_VERBS`（`:53`）、`SESSION_TYPES`（`:80`）、`HOST_AUDIT_DETAIL_KEYS`（`:101`）、`HostAuditLog`（`:270`） | 加 `debug` 动词、`debug` sessionType、`probe/target/address/bytes/mode` 白名单键；`recordBestEffort`；不记值/路径/token。 |
| 日志归档 | `LOG_RECORD_KINDS`（`log-archive.js:53`）、`recordKindOf`（`:256`）、`openSession`（`:1406`） | 不新增 `s` 值；`source:"debug"` 映射到 `sys`；`openSession` 加 `raw:false`；`logs.read`/`logs.sessions` 透明可用。 |
| MCP | `TOOLS`（`mcp-face.js:100`）、`TOOL_ACTIONS`（`:352`）、`withProject`（`:43`）、`rpcRequest`（`:530`）、`mcpResult`（`:591`） | 加第 13 个工具 `debug`；`rpcRequest` 按 `action` 映射到 12 个 host 动作；参数规则与 L0 表共用；不新开 MCP 错误码。 |
| 烧录 | `runSerialFlash`（`actions.js:1149`）、`withFlashSuspended`（`serial-service.js:1534`）、`flash-tool.js:738` | 不动；调试面独立；只共享 project 级设备操作锁。 |
| 组合根 | `app/services.mjs:91`、`app/main.mjs` | 只在这里 `new DebugService`/`ProbeCatalog`/`DebugSession`；G3 守卫。 |
| 守卫 | `test/architecture.test.mjs`、`test/architecture-guards.mjs` | 更新动作数 41→53、G4 族表自动覆盖 `debug`；新增模块按 L0–L5 登记；不碰测试（本卡）。 |

### 12.2 后续实现改动清单（不在本卡执行）

> 仅用于评审确认工作量与撞车面；本卡不修改任何代码/测试。

**新增（建议）：**
- `host/debug-parameters.js`（L0）：动作枚举、参数 schema/规则、描述常量。
- `host/debug-targets.js`（L0）：目标 profile 表（RAM 范围/身份地址/reset 语义）。
- `host/elf-image.js`（L0）：最小 ELF32/64 解析与 RAM-only 校验。
- `host/probe-catalog.js`（L1）：Windows PnP 被动枚举 + 探针表。
- `host/openocd-rpc.js`（L1）：Tcl RPC 客户端/解析/超时。
- `host/debug-session.js`（L2）：会话、行缓冲、订阅、子进程句柄。
- `host/debug-service.js`（L3）：创建/关闭/探针占用/设备操作锁/审计。
- `host/device-operation-lock.js`（L3）：project 级设备操作锁。
- `host/debug-stream.js`（L4）：调试私有日志流（与 `stream.js` 同构）。
- `test/debug-*.test.mjs`（实现时新增；本卡不建）。

**修改（实现时）：**
- `host/protocol.js`：`ACTION_NAMES.DEBUG`、`ACTION_LIST`、可能新增 `DEBUG_*` 常量（如日志流路径在 `stream-paths.js`）。
- `host/actions.js`：`ROWS_DEBUG`、`P_DEBUG_*`、`HANDLER_NAMES`、处理器、审计挂钩、设备锁。
- `host/operation-result.js`：`SERVICE_ERROR_PREFIXES` + `ERROR_CODE_FAMILIES`。
- `host/host-audit.js`：`AUDITED_VERBS`、`SESSION_TYPES`、`HOST_AUDIT_DETAIL_KEYS`。
- `host/session-registry.js`：`SESSION_KINDS.DEBUG`。
- `host/session-state.js`：`INTERNAL_STATES.debug`、`STATE_TABLE.debug`。
- `host/serial-service.js`：`SESSION_TYPE_OF_KIND.debug`、`listSessions` 投影分支、`close` 按 kind 分派（或注入 `debugService`）、`getSession` 收紧为串口 kind（防止 `serial.*` 误拿调试会话）。
- `host/actions.js`：`sessionOf` 按 `sessionType` 显式分派（或依赖上一条的 kind-aware `getSession`），确保 `serial.*`/`ssh.*`/`debug.*` 各拿各的会话。
- `host/log-archive.js`：`recordKindOf` 的 `debug→sys`、`openSession` 的 `raw:false`。
- `host/log-persister.js`：调试会话的挂接（或复用参数化后的 `attachLogPersister`）。
- `host/mcp-face.js`：第 13 个工具、`DEBUG_TOOL_ACTIONS`、`rpcRequest` 分支、描述预算守卫（**并行压缩分支合入后再改**）。
- `app/services.mjs` / `app/main.mjs`：构造/注入 `DebugService`、调试流、关停顺序。
- `client-src/lib/error-copy.js`（或等价错误表）：人类可见的 `debug/*` 文案（架构要求：新错误码必须进 Client 错误表）。
- 文档：`CONTEXT.md`、`docs/ARCHITECTURE.md`（第三会话种类/新模块/层）、`docs/MCP-TOOLS.md`（debug 章节）、`README.md`、`docs/DETAIL.md`；测试计数 41→53、工具 12→13、JSON 预算。

---

## 附录 A：请求/响应示例

### A.1 `debug.probes`

```json
// POST /rpc
{ "action": "debug.probes", "params": {}, "client": { "kind": "shell", "pid": 4242 } }
```

```json
{ "ok": true, "value": {
  "tools": { "openocd": { "available": true, "version": "0.12.0", "source": "path", "scriptsFound": true } },
  "probeCatalog": { "available": true, "source": "windows-pnp" },
  "probes": [
    { "probeId": "stlink:usb:6&61C3BDB&0&11", "type": "st-link", "friendlyName": "STM32 STLink",
      "vendorId": "0483", "productId": "3748", "serial": null, "location": "6&61C3BDB&0&11",
      "status": "ok", "interfaceConfig": "interface/stlink.cfg" }
  ],
  "targets": [
    { "id": "cortex_m", "name": "Generic Cortex-M", "config": "target/cortex_m.cfg", "phase": "P1" }
  ]
} }
```

### A.2 `debug.open`

```json
{ "action": "debug.open",
  "params": { "probeId": "stlink:usb:6&61C3BDB&0&11", "target": "auto", "control": "readonly" },
  "client": { "kind": "shell", "pid": 4242 } }
```

```json
{ "ok": true, "value": {
  "session": {
    "id": "debug-1", "sessionType": "debug", "name": "STM32 STLink #1", "project": "C:\\work\\demo",
    "agent": null, "openedBy": "human", "openedAt": 1766000000000,
    "state": "open", "presence": "online", "active": false, "unread": false,
    "probeId": "stlink:usb:6&61C3BDB&0&11", "probeType": "st-link",
    "target": { "name": "cortex_m.cpu", "config": "target/cortex_m.cfg", "core": "cortex-m3",
                "state": "running", "idcode": "0x1ba01477", "cpuid": "0x412fc231",
                "dbgmcuIdcode": null, "voltage": 3.3 },
    "targetState": "running", "control": "readonly"
  },
  "probe": { "probeId": "stlink:usb:6&61C3BDB&0&11", "type": "st-link" },
  "target": { "state": "running", "idcode": "0x1ba01477", "cpuid": "0x412fc231", "voltage": 3.3 },
  "openocd": { "version": "0.12.0" }
} }
```

### A.3 R2 / R3

```json
// halt：会话必须 control:"full"
{ "action": "debug.halt",
  "params": { "sessionId": "debug-1", "confirm": true, "reason": "acceptance: read registers" },
  "client": { "kind": "shell", "pid": 4242 } }
```

```json
// reset：先 plan，再带 token 执行
{ "action": "debug.plan",
  "params": { "sessionId": "debug-1", "planAction": "reset", "mode": "halt" },
  "client": { "kind": "shell", "pid": 4242 } }
```

```json
{ "ok": true, "value": {
  "planId": "plan-1",
  "plan": { "planAction": "reset", "mode": "halt", "target": { "state": "halted" } },
  "confirmToken": "<opaque>", "expiresAt": 1766000120000
} }
```

```json
{ "action": "debug.reset",
  "params": { "sessionId": "debug-1", "mode": "halt", "confirmToken": "<opaque>",
              "reason": "acceptance: reset to known state" },
  "client": { "kind": "shell", "pid": 4242 } }
```

```json
{ "ok": true, "value": { "sessionId": "debug-1", "mode": "halt", "state": "halted",
  "target": { "state": "halted", "idcode": "0x1ba01477" } } }
```

### A.4 MCP `debug` 工具

```json
// tools/call
{ "name": "debug", "arguments": {
  "project": "C:\\work\\demo", "action": "memory", "sessionId": "debug-1",
  "address": "0x08000000", "length": 64, "encoding": "hex"
} }
```

```json
// content[0].text（成功）
{ "ok": true, "sessionId": "debug-1", "address": "0x08000000", "length": 64,
  "encoding": "hex", "bytes": "00 40 02 20 ...", "target": { "state": "halted" } }
```

```json
// content[0].text（失败；isError:true）
{ "ok": false, "error": { "code": "debug/target-running",
  "message": "target is running; halt it explicitly before reading registers or memory",
  "details": { "state": "running", "required": "halt" } } }
```

---

## 附录 B：术语与缩写

| 术语 | 含义 |
|---|---|
| 调试会话（debug session） | 一个 Host 会话，绑定一个探针、一个 OpenOCD 子进程、一个目标状态与一条日志缓冲。 |
| 探针（probe） | ST-Link/J-Link/CMSIS-DAP 等 USB 调试适配器；不是 COM 口。 |
| 目标（target） | 被调试的 MCU/SoC；由 OpenOCD target profiles 描述。 |
| R0/R1/R2/R3 | 本设计的安全分级（只读发现 / 只读调试与会话 / 执行控制 / 破坏性操作）。 |
| plan token | `debug.plan` 签发的一次性确认凭据；不是授权令牌。 |
| RAM-only load | 只把 ELF 的 `PT_LOAD` 段写入目标 RAM，绝不写 Flash/外设。 |
| Tcl RPC | OpenOCD 的 `tcl_port` 控制接口；本设计的控制面。 |

---

**评审提示**：本文的每个动作名、参数与错误码都对应 §12.1 的现有机制；实现时若发现任何一项无法落进现有 `ACTION_NAMES`/`ACTION_PARAMS`/`SERVICE_ERROR_PREFIXES`/`HOST_AUDIT_*` 结构，应先回到本文修正契约，而不是在实现里另开一条路。
