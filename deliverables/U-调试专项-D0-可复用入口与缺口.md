# 调试专项 D0：可复用入口与缺口

- **任务**：无板准备工程师 D0（只读梳理 + 候选工具核查）；正式专项设计到达后补齐映射/差异。
- **日期**：2026-12-18。
- **工作区/分支**：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`，分支 `yanen-bohoon/debug-d0`。
- **冻结基线**：main `af059f4`（产品代码 `f1630e0`）；本报告所有行号均指该提交。
- **正式输入**：`deliverables/design-input/明窗嵌入式调试专项设计-v1.0.md` / `.pdf`；**v1.1（ESP32-S3 首验修订）已到并优先**：`deliverables/design-input/明窗嵌入式调试专项设计-v1.1-ESP32-S3首验.md`（SHA256 见 §1.1）。旧稿 `deliverables/调试场景-MVP设计.md` 保留不动，只作历史输入。
- **本文性质**：只读审计与记录；未改产品代码/测试，未安装工具/驱动，未连接探针/板/真实串口，未启动/连接稳定版 Host，未进入 `stable-install` 工作区。

---

## 0. 结论摘要

1. **正式设计 v1.0 已纳入**：第 2–3 页的已有能力取舍、第 7–9 页预算合同、第 10 页 D0–D3 执行单、第 12 页模块交付模板均已逐项映射到实际代码；D0 只提炼，不实施（§2）。
2. **旧调试 MVP 没有落地为产品代码**：仓库里没有 `debug.*` 动作、`debug` 会话种类、`debug` MCP 工具、OpenOCD 适配器或探针目录；实际交付的是 F1–F7 与设备/运行模型等底座（§3、§4）。旧稿的 41→53 动作、12→13 工具、12 KB→16 KB 提议均未实现；正式设计也明确 12 KB 不放宽。
3. **MCP 12 KB 余量只有 497 B（4.04%）**：当前 12 个工具 `JSON.stringify(TOOLS)` = **11,791 B**，守卫 12,288 B；按旧稿的合并 schema 加一个 `debug` 工具，空描述也要 12,912 B，900 字符描述要 13,812 B。**在参数必须由 schema 校验的前提下，12 KB 内放不下第 13 个工具**；D1/D2 必须按正式设计先压缩/按需发现，或把公开 MCP 项列为未通过，不能擅自上调守卫（§5）。
4. **可复用入口清楚，但不是“开箱即用”**：F1 身份/能力、F2 取消链、F3 烧录有界输出、F4 传递背压、F5 订阅关闭、F6 持久化水位、F7 能力声明、1A 设备/端点/运行模型都有实际文件/函数/测试；但调试会话种类、日志 `source:"debug"`、审计 `debug` 词汇/白名单、`debug/` 错误族、设备操作锁都还不存在（§4、§7）。
5. **找到一个 OpenOCD 候选，但不是设计基准**：`C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe`，4,131,328 B，SHA256 `46ffe44c…d14d878`，版本 `v0.12.0-esp32-20240318`。它带 `target/stm32u5x.cfg`（U5 家族级），但没有 U5A5/板级专门配置；其 `stm32x5x_common.cfg` 的 `examine-end` 确实写 DBGMCU（调试/看门狗）寄存器，`reset-init` 写 PLL/电压/FLASH_ACR——**不能声称“默认无扰”**；未在真实探针/板上验证（§8）。
6. **无板可做/不可做已分开**：可做静态审计、源码导入计数、MCP 预算、候选脚本/哈希/事件钩子检查、假进程/模拟后端、夹具 UI 与性能方法演练；不可做真实探针/目标、USB/COM 枚举、OpenOCD `init/examine/reset`、寄存器/内存读写、烧录、U5A5 实板确认、稳定 Host 连接（§7、§8.7）。
7. **等 D1 前需要澄清的重点**：用哪个 OpenOCD 发行包（xpack 0.12.0-7 未找到 vs ESP-IDF 构建）、debug 动作是否/何时进入公开动作面与 MCP 12 KB 如何取舍、日志/审计/会话种类/错误族的契约扩展、OpenOCD 配置副作用的可接受边界、ST-Link HLA vs dapdirect、以及资源仲裁模型（§9）。
8. **v1.1 的 S3 首验后续进展**：接收机已确认为 **`D:/BHDJ/G030_TEVAE/TEVAE_ESP32_RS` 的 `receiver`**（产品接收机；C `tests/rx_keepalive_test.c` 仅台架备份，不写入）。RS receiver 已在隔离副本构建：ELF 219,484 B / app 91,424 B，写入计划 `0x10000..0x2651F`（app-only，不碰 NVS/分区表/thermal_base）。owner 后续让 COM19 枚举（MAC `CC:68:C7:8D:B4:0C`），S1 已完成 12 分钟在线观察（145 次 RX ready、0 掉线/重枚举）；owner 安装 oem37/libwdi 驱动后 **S2 CPU0 链路成功**（halt/PC/PS/A1/resume，PC 映射到 `<esp_hal::delay::Delay>::delay`），**CPU1 examination 失败（原因未定）**；`gdb_port 0` 的临时端口问题已通过 `disabled` runner 复测消除（无 listener）。**未写入/未擦除**；详见 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`（S0 见 `deliverables/U-调试专项-S0-S3首验现场核查.md`）。

---

## 1. 版本与只读边界

### 1.1 版本与提交

| 项 | 值 | 证据 |
|---|---|---|
| 冻结 main | `af059f405772152380c7365e3e400f03cfaa714c` | `git rev-parse af059f4` |
| 产品代码 | `f1630e0252bc4f6054f33adf46f40b464a3259e3`（阶段 0–4 收口） | 总报告 §1、阶段 0；本报告代码行号按 af059f4 |
| 工作区分支 | `yanen-bohoon/debug-d0` | `git branch --show-current` |
| 工作区 HEAD | `af059f4`（见 §1.2 的对齐说明） | `git rev-parse HEAD` |
| 正式设计 md SHA256 | `6e29f73177e05a1ccbc04442f669eddc3fd63f9e966ddfd59311e99bf5ad8a54` | `sha256sum deliverables/design-input/*` |
| 正式设计 pdf SHA256 | `801b86df68bf19e49f501ecbcefe35704eae57d8b30d56711395fa7d2ca27ff3` | 同上 |
| v1.1 修订 md SHA256 | `4277a93b2f00f7b9f3353df4d5dc7681b2dfbcff556fcfc391b4bca04905825f` | `sha256sum deliverables/design-input/*` |
| 产品 version | `@local/skylight 0.4.0`；`PROTOCOL_VERSION = 2`；`MCP_SERVER_VERSION = 0.3.0` | `host/protocol.js:21/32`；`package.json` |

**实际导出的公开面（本次运行时导入核对，不是文档抄写）**：

```text
protocolVersion   = 2
mcpServerVersion  = 0.3.0
actions           = 41（publicActions = 41）
events            = 15
MCP tools         = 12
internal actions  = ['runs.create', 'runs.evidence']
shell-only actions= ['devices.list', 'devices.state']
drivers           = ['serial-port-catalog', 'demo-probe', 'device-projection']
capabilities      = port-catalog.read(ports.list, shell), sim.probe(action:null, entries:[]),
                    devices.list(shell, requires humanTerminalInput),
                    devices.state(shell, requires humanTerminalInput)
```

证据：`deliverables/evidence/debug-d0/runtime-surface.json`。注意 `app/services.mjs:2` 的注释仍写“39 个动作”，是文档漂移；`host/protocol.js:133` 与守卫 `test/architecture.test.mjs:826/831` 都是 41。

### 1.2 工作区对齐（透明记录）

到达时该工作区分支指向 `f50b2bc`，比冻结 main `af059f4` 落后 165 个提交，且工作区干净、无本地提交。为对齐冻结基线，执行了：

```sh
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/debug-d0
export GIT_WORK_TREE=$PWD
git merge --ff-only af059f4
```

这是工作区指针/文件内容的快进，不是产品代码修改；之后所有代码行号、测试计数与文档引用都以 `af059f4` 为准。未在 WSL 执行 `git worktree add/prune`。

### 1.3 隔离与禁止事项

- **稳定版线**：未进入 `/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/stable-install`；未启动/连接稳定版 Host；未覆盖安装；未调用安装版；未合入稳定版。
- **用户数据**：未打开/读取真实 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`~/.dsh` 的文件内容；OpenOCD 文件名检索只做 `find`/`where` 的路径匹配（§8.1 记录限制）。
- **硬件**：未连接/打开任何探针、ST 板、真实串口、SSH、设备或凭据；未烧录；未执行会枚举 USB 或写设备的 OpenOCD 命令。
- **工具**：未安装/升级 OpenOCD、驱动或任何工具；未改 PATH/注册表/系统目录；未下载 OpenOCD。候选工具只读 `--version` 与脚本检查（§8）。
- **仓库**：未改 `app/`、`host/`、`mcp/`、`shell/`、`client-src/`、`client.js`、`test/`、`package.json`、`scripts/runtime-perf/`；未动 `seasnake`/`packaging`/`wrasse` 工作区；只在 `debug-d0` 工作区新增交付物/证据/只读脚本。
- **测试**：本轮未复跑全量 `npm test`；引用既有阶段自测/评审记录，并用源码导入/静态检查复核实际导出面。没有把“未复跑”写成“通过”。

### 1.4 方法与证据

- 代码：直接读 `host/`、`mcp/`、`shell/`、`client-src/`、`app/` 的实际文件，并 `node --input-type=module` 导入 `host/protocol.js`、`host/mcp-face.js`、`host/driver-catalog.js`、`host/actions.js` 核对计数（无 Host、无服务、无文件写入）。
- 文档：`deliverables/U-新一代技术*`、阶段 0–4 自测/评审、`deliverables/调试场景-MVP设计.md`、正式设计 v1.0 md、性能/GPU 报告。
- 证据目录：`deliverables/evidence/debug-d0/`；复跑脚本：`scripts/debug-d0/`。
- 明确未验证：真实探针/板、真实 OpenOCD `init/examine`、真实串口、真实 MCP Agent 握手、真实 Electron 交互、真实性能/GPU 测量。

---

## 2. 与正式设计 v1.0 的映射与差异

> 对应关系：md 的「已有能力与旧方案的取舍」（第 2–3 页）、「与旧稿不同的五项决定」（第 3 页前后）、「轻量模块的预算合同」/「如何把常驻成本压低」/「性能验收与防止空测」（第 7–9 页）、「无板阶段执行单」（第 10 页）、「后续新增模块的交付模板」（第 12 页）。

### 2.1 已有能力取舍：设计说“沿用”，实际代码是什么

| 正式设计要求 | 实际交付（文件/函数/测试） | D0 结论 |
|---|---|---|
| 沿用 1A 设备、端点、运行记录、身份/绑定/代次/六轴（`420c4e2`） | `host/device-model.js`（Device/Endpoint/Run、`OBSERVATION_AXES`、`controlVerdict`）；`host/device-observation.js`（`StateProjection`、TTL/stale/disconnect）；`host/device-service.js`（`addDevice/addEndpoint/bindDevice/observeSession/listDevices/deviceState/requireControl/createRun`）；`test/device-model.test.mjs`、`test/device-actions.test.mjs`、`test/device-hardening.test.mjs` | **可复用**；无真实探针/目标观测器，只有夹具/调用方证据（§4.8） |
| 每个 debug 动作继承 F1–F3 的主体、期限、取消、审计 | `host/client-identity.js`；`host/actions.js:2082` `runRequest`；`host/operation-registry.js`；`host/host-server.js:127`；`mcp/proxy.mjs:619`；测试 `test/client-identity.test.mjs`、`test/operation-lifecycle.test.mjs`、`test/shell-rpc-cancel.test.mjs`、`test/mcp-cancel-deadline.test.mjs` | **可复用**；debug 动作只需 `row.run(ctx)`，上下文已带 `identity/capabilities/signal/deadlineAt/cancelRequested`（§4.1、§4.2） |
| 日志、缺口、落盘水位复用 F4–F6，不另起事件总线/日志服务/WebSocket | `host/stream.js`、`host/read-backpressure.js`、`shell/frame-flow.js`、`shell/main.mjs`、`client-src/model/serial-log-model.js`、`host/log-archive.js`、`host/log-persister.js` | **可复用**（背压/水位）；但 debug 的 `source:"debug"`、`raw:false`、会话种类/日志 kind 未接（§4.4–4.6、§7 G3/G4） |
| F7 先例：`sim.probe`、参数定义一处、避免按序号在公共表接线 | `host/driver-contract.js`（`defineCapability`/`defineDriver`/`assembleDriverRegistry`）；`host/driver-catalog.js`；`host/drivers/serial-port-catalog.js`、`demo-probe.js`、`device-projection.js`；`test/driver-contract.test.mjs`、`ports-differential.test.mjs`、`demo-driver.test.mjs` | **可复用为 D1 模拟后端入口**；但要新增 debug 动作名/公开动作或保持内部可达，需先决策（§4.7） |
| 设备摘要：原界面按已有区域显示调试事实；shell 专用读取边界；Agent 经独立授权动作 | `host/drivers/device-projection.js`（`devices.list/state`, shell-only, `requires.humanTerminalInput`）；`host/device-read-actions.js`；`host/device-actions.js`；`client-src/model/device-status-model.js`；`client-src/ui/device-status.js`；`test/device-shell-entry.test.mjs`、`device-status-ui.test.mjs` | **可复用壳投影模式**；当前摘要没有 debug 字段，也没有 debug 面板 |
| 性能/GPU 套件复用方法/证据格式，只补模块场景 | `scripts/runtime-perf/`（六场景、A/A、AB/BA/AB、8300 行、离线校验/重算）；`scripts/runtime-gpu-*`；报告 §6 | **可复用**；D3 只加模块场景，不改原六场景口径 |

### 2.2 “与旧稿不同的五项决定”逐条对照

1. **保留 12 个动作语义规划，按授权和证据分段暴露；不挤占既有能力，保持 MCP 总预算守卫。**
   - 实际：没有 debug 动作；公开动作仍 41，MCP 仍 12；`ACTION_NAMES` 没有 DEBUG 族。D0 同意“语义规划可保留”，但**当前 12 KB 余量不允许新增第 13 个工具**（§5）；“分段暴露”必须先从内部/shell-only/假后端开始。
2. **区分查看已有记录、发现探针、连接目标、主动读取、改变执行状态；只读也评估驱动真实影响。**
   - 实际：设备模型已有 `binding/controlVerdict` 与六轴；但没有探针目录/目标状态/真实驱动影响评估。D0 的 OpenOCD 脚本检查证明“examine 也可能写 DBGMCU/看门狗”，所以这一条是**必须保留的硬约束**（§8.5）。
3. **内置工具可离线随包分发，默认不加载；工具库/界面/符号解析随使用启动；禁止常驻轮询。**
   - 实际：产品没有内置 OpenOCD；`package.json`/`resources` 没有 `vendor/openocd`；设备摘要当前 2s 轮询（`DEVICE_STATUS_POLL_MS = 2000`，`client-src/model/device-status-model.js:20`），是既有只读投影，不是调试轮询。D0 未改；D1/D3 不得为调试再加常驻轮询。
4. **重用紧凑状态摘要与日志；外部 IDE、反汇编、寄存器大面板不进首屏。**
   - 实际：阶段 4 的紧凑摘要已挂在现有会话页；日志视口是既有虚拟列表；没有 debug 面板。正式设计这一条与阶段 4 的实际落点一致。
5. **探针独占与目标控制分别仲裁；ESP32 烧录和 SWD 能否并行按实际资源关联判定。**
   - 实际：只有 `withFlashSuspended`（同一串口会话的烧录窗口）和 SSH 输入仲裁；**没有** `host/device-operation-lock.js`，也没有 probe 占用表。D0 不能把旧稿的“project 级设备操作锁”当成已交付；D1/H1 需要正式设计给出仲裁模型（§9）。

### 2.3 第 7–9 页预算合同（正式设计建议限额；尚无调试实测）

> 正式设计明确：这些是“首版建议限额”，不是实测承诺；结构约束可直接检查，数值需固定环境 A/A 与 A/B 校准；不能用删功能/降低可靠性/移出统计范围达成。

| 阶段 | 结构要求 | 建议增量目标 |
|---|---|---|
| 已安装、从未调用 | 只有能力描述；零新增进程、监听端口、周期定时器、USB 枚举、调试 DOM | Host 私有提交 ≤2 MiB，整树 ≤8 MiB，首屏中位新增 ≤30 ms |
| 仅枚举或查看状态 | 事件触发/单次请求；无探针不拉工具、不反复重试；缓存只留最近一次摘要 | 枚举后回到未用预算 |
| 一个活跃调试会话 | 一个工具进程、控制队列串行、不常驻 GDB | Host 新增 ≤8 MiB，含 OpenOCD 整树新增 ≤64 MiB，静止单核 CPU 新增 ≤1 个百分点 |
| 按需解析 | 流式读 ELF 索引、详情按页取；同时至多一个解析任务 | 额外工作区初值 16 MiB，超出返回部分结果 |
| 关闭后 60 秒 | 新增子进程、监听、占用、订阅、计时器、在途回调均为零 | 整树残留 ≤8 MiB，Host ≤2 MiB；10 轮趋势 |
| 有界配置（第 8 页） | 控制请求在途 1/等待 8；内存读默认 64 B、每次至多 1 KiB；控制帧 64 KiB；工具日志尾部至多 256 KiB；最新状态 1 份 + 最近 16 条摘要、单条 ≤4 KiB；关闭目标 3 s | 触顶行为按设计表（拒绝/分页/清退/归档/隔离） |

**D0 结论**：当前仓库没有调试模块的实测数据；性能报告只覆盖现有产品场景。D3 必须用同一套 runtime-perf/GPU 方法测“未用/已用/关闭后”三态，不得把这些建议限额写成已达成（§6）。

### 2.4 第 10 页 D0–D3 执行单

| 批次 | 正式设计要求 | D0 当前状态 |
|---|---|---|
| D0 差异核查 | 核实旧稿/已交付模块/驱动入口/权限/MCP 余量/预算基线/工具和脚本清单；逐项证据或明确未验；候选不确定性不阻断模拟路径 | **本报告**：模块/权限/MCP/性能/OpenOCD 候选均已列；无板不可做的已明列（§7、§8） |
| D1 模拟闭环 | 先复用 F7 登记模拟后端；接入主体、代次、运行记录、取消、进度、游标、既有摘要；真实 Host/窗口/隔离 MCP 同一操作号；默认关闭零新增工作 | **未开始**（按指示；D1 另行派工）。可复用入口见 §4；需要先解决公开动作/MCP 预算/会话种类/日志/审计契约（§9） |
| D2 工具与异常 | 与 D1 共享接口；受控假进程注入拆帧、并帧、超长、晚到、崩溃、工具缺损、占用；超时后旧回应不污染下一条、无孤儿；具备隔离条件才检查真工具版本/离线空配置 | **未开始**。D0 已只读检查候选 `--version`/脚本；真工具 `init/examine` 不执行（§8） |
| D3 资源与交付 | 复用性能套件，完成未用/已用/关闭后三态、模拟异常与负例、保留脚本；变更清单/复跑证据/未验项/回退开关/独立评审；只交开发线 | **未开始**。方法可复用 §6；D3 另派 |

### 2.5 第 12 页模块交付模板（D0 只登记，不实施）

每个新能力要回答：价值与入口、资源与权限、生命周期、成本表、数据与证据、最小变更、验收与回退。D0 把这些作为 D1/D3 的检查项：

- **价值与入口**：用户看见什么、Agent 能做什么、触发前确实不工作；当前没有 debug 入口，不能把旧稿文档当已实现。
- **资源与权限**：探针/目标/串口/日志/子进程的相互影响；谁可操作/取消/接管；当前只有 F1 能力模型与 1A 绑定/代次，没有 probe 租约。
- **生命周期**：首次加载、失败、掉线、重连、关窗、关闭后句柄；当前 F2 操作登记表可覆盖调用生命周期，OpenOCD 子进程生命周期未实现。
- **成本表**：安装/未用/激活/峰值/关闭残留/累计预算；当前没有调试实测。
- **数据与证据**：归属、上限、超时、截断、丢失、来源；现有日志/raw/审计/证据引用可复用，但 debug 日志/审计扩展未接。
- **最小变更**：新增公共触点、MCP 字节、首屏节点、后台进程/依赖；F7 能把同类驱动公共触点降到 1–3 个文件，但 debug 动作/工具有额外约束。
- **验收与回退**：一条命令复跑、负例能失败、单独关闭该模块；D3 才做，D0 只记录。

### 2.6 正式设计相对旧稿的关键差异（D0 必须记住）

| 主题 | 旧稿（调试场景 MVP） | 正式设计 v1.0 | D0 处理 |
|---|---|---|---|
| MCP 预算 | 建议 12→16 KB，第 13 个 `debug` 工具 | 保留 12 KB，不放宽；放不下就压缩/按需发现，仍不行则公开项单列未通过 | **按正式设计**；§5 实测余量 497 B，第 13 个工具放不下 |
| 调试动作 | 新增 12 个 `debug.*`，41→53 | 保留 12 个语义规划，按授权/证据分段暴露；不挤占既有能力 | 当前 0 个已实现；D1/D2 再定公开面 |
| 风险表述 | 默认只读、attach 不 halt | 明确“设备识别也可能改变目标”；未知配置默认不允许主动连接 | D0 找到的候选确实在 `examine-end` 写 DBGMCU（§8.5） |
| 工具分发 | OpenOCD 随包内置 xpack 0.12.0-7 | 内置工具可离线随包分发、默认不加载；固定版本/哈希/许可证 | 当前产品未内置；找到的候选是 ESP-IDF 构建，不是 xpack 0.12.0-7 |
| 人视图 | 调试面板 + 故障解码 + 场景包 | 首屏保持原样；只复用紧凑摘要/日志；详情按需；不做隐藏组件/常驻刷新 | 当前只有设备摘要；D1/D3 不得新增首屏调试卡 |
| 资源仲裁 | 旧稿建议 project 级设备操作锁 | 探针独占与目标控制分别仲裁；按实际资源关联 | 两个都未实现；D1 前需澄清 |
| GDB/Telnet | 旧稿 Tcl RPC，gdb/telnet 端口 0 | 优先验证 Tcl RPC；GDB/Telnet 显式禁用，不能把端口 0 当可靠禁用 | 候选脚本未设置端口，默认值需启动参数显式关闭；未实测 |
| 实板验收 | NUCLEO-U5A5ZJ-Q，Phase 2 | H0–H2 分级；H0 只发现，H1 显式连接/读，H2 授权控制 | 无板，全部未做 |

### 2.7 v1.1（ESP32-S3 首验修订）的增补与差异

正式设计 v1.1 把当前优先从 STM32 改为 **ESP32-S3 首验**，并明确：

| v1.1 要求 | 实际/发现（D0/S0） | 结论 |
|---|---|---|
| 当前接入的 G030 TEV 发送机 ESP32-S3，允许刷入 `D:/BHDJ/G030_TEVAE/TEVAE_ESP32` 的接收机固件使其常在线 | 协调方已确认：接收机用 **RS 工作区 `TEVAE_ESP32_RS` 的 `receiver`**（产品接收机，COM19 接收机）；C 工作区 `tests/rx_keepalive_test.c` 是 bring-up 台架，仅备份、不写入 | **已确认**；RS receiver 已隔离构建，未写入 |
| S0 核实实际工作区/构建说明/发送接收角色；尊重未提交内容；隔离构建；不默认分支/历史 bin 猜测 | C `main@fac91e1`（15 个未提交修改）是发送/深睡节点；RS `main@c02089c`（12 个未提交修改）有 receiver；隔离副本构建；未改原工作区；未使用历史 bin | 完成（见 S0 报告） |
| 核对同一 PCB 引脚/供电/外设/分区/睡眠/USB 引脚/USB Serial/JTAG | `app_config.h` 与 HANDOFF 引脚一致；USB IO19/20；UART2 LoRa；UART1 G030；C 分区 `nvs 0x9000`/`phy 0xF000`/`app 0x10000+0x100000`；RS 分区另有 `factory 0x10000+0x3E0000`/`thermal_base 0x3F0000+0x6000`；`CONFIG_ESP_CONSOLE_SECONDARY_USB_SERIAL_JTAG=y`；生产发送固件 deep sleep；receiver 常在线 | 完成；G030 UART 波特率 921600 vs HANDOFF 115200 漂移已记录 |
| 用稳定标识/物理路径/历史记录交叉确认；运行时核对芯片 ESP32-S3；多候选停止写入 | S0 当时 6 分钟无枚举；owner 后续让 COM19 枚举（MAC `CC:68:C7:8D:B4:0C`）；S1 完成；S2 CPU0 成功、CPU1 失败（见实测报告） | S0 停止写入；S1/S2 见实测报告 |
| 记录发送机可恢复构建/可信原件/恢复步骤 | C `build_prod`/`releases` app+full 哈希已登记；app-only `0x10000` 恢复命令已写 | 完成（未执行） |
| S1 预置镜像+匹配 ELF/版本/摘要/活动分区/写入范围；优先 app-only；不猜偏移/不全擦/不改 eFuse/NVS | RS receiver ELF 219,484 B / app 91,424 B、RS 分区表/SHA256；写入范围 `0x10000..0x2651F`；不写 NVS/分区表/bootloader/thermal_base | 已备；未写入（owner 已外部写入） |
| 11 分钟观察跨两个 ~298s 周期；记录掉线/重枚举/重启/串口/只读反馈 | 12 分钟、145 次 RX ready、0 掉线/重枚举/重启；frames=0，无 TEVA1/TEV_JSON | **完成**（见 S1/S2 报告） |
| S2/S3 核对 USB Serial/JTAG CDC+JTAG、Espressif OpenOCD、`board/esp32s3-builtin.cfg`、工具链/脚本 | OpenOCD v0.12.0-esp32-20240318；`esp_usb_jtag` VID:PID 303A:1001；脚本哈希/事件钩子已登记；S2 CPU0 examine/halt/PC/PS/A1/resume；CPU1 `Unexpected OCD_ID=0`（未定）；端口 disabled 复测无 listener | S2 部分成功 |
| 明窗 e2e：MCP→Host→适配器→S3，窗口同源证据；断开回收；串口继续；接收机在线 | 无 debug 适配器/MCP 工具；未启动 Host；未用模拟替代 | 未验/阻塞 |
| 保留接收机在线；留存发送机恢复办法；报告外部 G030 断电/USB 睡眠/驱动/工具链/多候选/无法无扰 | 接收机在线（S1/S2 后 RX ready）；恢复原件已登记；驱动阻塞已记录 | 见 S1/S2 报告 |

**结论**：v1.1 不改变 D0 的底座结论；它把首验对象改为 S3，并要求真实写入/调试。S1 已完成 12 分钟在线观察；S2 驱动修复后 CPU0 链路成功、CPU1 examination 失败（未定）、端口 disabled 复测无 listener；未写入/未擦除任何镜像。详细证据与最小下一步见 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`（S0 见 `deliverables/U-调试专项-S0-S3首验现场核查.md`）。

---

## 3. 原调试 MVP 与 1A/1B 实际交付的差异

### 3.1 旧稿的设计承诺 vs 仓库实际

| 旧稿承诺（`deliverables/调试场景-MVP设计.md`） | 仓库实际（af059f4） | 差异/结论 |
|---|---|---|
| 新增 `debug` 族 12 个动作，41→53 | `host/protocol.js:87` `ACTION_NAMES` 仍 6 族 41；无 `DEBUG`；`host/actions.js:788` 登记表 41 行 | **未实现** |
| 第 13 个 MCP 工具 `debug`，`MCP_SERVER_VERSION 0.4.0` | `host/mcp-face.js:52` 12 个工具；`host/protocol.js:32` 0.3.0 | **未实现**；正式设计也要求先过 12 KB |
| `host/debug-session.js` / `debug-service.js` / `debug-parameters.js` / `debug-targets.js` / `debug-faults.js` / `debug-halt-reason.js` / `elf-symbols.js` / `elf-image.js` / `probe-catalog.js` / `openocd-rpc.js` / `debug-stream.js` | 仓库无这些文件 | **未实现** |
| `SESSION_KINDS.DEBUG`、`session-state` debug 映射、`listSessions` debug 分支 | `host/session-registry.js:16` 只有 `SERIAL` / `SSH_TERMINAL`；`host/serial-service.js:23` 只有 serial/ssh 映射；`listSessions` 对未知 kind 回落 `serial` | **未实现**；新增 debug kind 需要投影分支与 kind-aware 查询（§4.9） |
| 日志 `source:"debug"` → `s:"sys"`；`openSession({kind:"debug", raw:false})` | `host/log-archive.js:53` `s` 仍 `rx/tx/flash/sys`；`recordKindOf`（`:266`）没有 debug 分支（会落到 `rx`）；`openSession`（`:1617`）接受 `kind` 但没有 per-session `raw:false`（raw 由全局 `#rawEnabled` 决定） | **部分可复用、关键映射未实现** |
| 审计 `debug` 动词/`sessionType:"debug"`/`probe,target,address,bytes,mode` 白名单 | `host/host-audit.js:54` 公开动作仅 host/sessions/serial/ssh；`:103` `SESSION_TYPES = serial/ssh/device`；`:124` 公开 `details` 仅 6 键，内部另 4 键 | **未实现** |
| 错误族 `debug/` | `host/operation-result.js:25` 9 个前缀无 `debug/`；`:50` 6 族无 debug | **未实现** |
| `host/device-operation-lock.js`（project 级设备操作锁） | 仓库无；只有 `host/serial-service.js:1547` `withFlashSuspended`、SSH 输入仲裁 | **未实现** |
| OpenOCD 随包内置 xpack 0.12.0-7 | 仓库无 `vendor/openocd` / `resources/openocd`；产品未内置 | **未实现**；候选是外部 ESP-IDF 构建（§8） |
| 调试面板/场景包/外部 IDE | 阶段 4 只有紧凑设备摘要；无 debug pane / 场景包 / IDE loopback | **未实现** |

### 3.2 1A/1B 实际交付（架构阶段，不是旧稿）

- **1A（F1 身份与权限）**：新增 `host/client-identity.js`；`host/actions.js` 用 verified identity/capabilities；`host/serial-service.js` 的 `writeTerminalInput` 要求人类能力；`app/main.mjs` 的 shutdown 只认 `shutdownHost`；测试 `test/client-identity.test.mjs` 8 条 + 设备加固 `test/device-hardening.test.mjs`。全量记录 1786/1769/7/10，定向 12/12。
- **1B（F2 取消链 + F3 烧录输出）**：`host/operation-registry.js`、`host/actions.js` context/digest/settle、`host/host-server.js` header/abort、`shell/preload-kernel.mjs` + `shell/main.mjs` + `shell/bridge.mjs`、`mcp/host-client.mjs` + `mcp/proxy.mjs`；`host/flash-tool.js` 64 KiB 尾巴/8 KiB 回包/增量 probe/省略计数。测试 `operation-lifecycle` 7、`shell-rpc-cancel` 6、`mcp-cancel-deadline` 4、`flash-output-bounds` 5；全量 1808/1791/7/10。
- **2A/2B（F4/F5/F6）**：`shell/frame-flow.js` 的 `FrameCredit`/UTF-8 字节额度；`shell/main.mjs` 限流/重订阅/1013；`shell/preload-kernel.mjs` `subscribeId`/ACK/unsubscribe；`host/log-archive.js` 的 `durabilityLag`/`lastDurableAt`/`inFlightBytes`/256 KiB 批预算；测试 `shell-subscribe-backpressure` 7、`shell-subscribe-lifecycle` 5、`log-durability` 12；全量 1820/1803/7/10。
- **阶段 3（F7）**：`host/driver-contract.js` 516 行、`driver-catalog.js` 3 个驱动、`serial-port-catalog` 迁移、`demo-probe`；24 条新测；全量 1856/1839/7/10。
- **阶段 4**：`host/drivers/device-projection.js` shell-only `devices.*`、`dispatchShell`、读审计 30s 合并窗口、`client-src/model/device-status-model.js` + `client-src/ui/device-status.js`；16 条新测；全量 1872/1855/7/10。

**结论**：1A/1B（架构阶段）与 1A 设备模型/阶段 4 的交付是“底座 + 设备只读投影”，不是旧调试 MVP 的调试能力。正式设计 v1.0 承接的是这些底座，而不是旧稿的 12 个动作已落地。

---

## 4. F1–F7 可复用入口（文件/函数/测试）

### 4.1 F1 身份与权限

| 入口 | 位置 | 说明 |
|---|---|---|
| 能力常量 | `host/client-identity.js:17/26/35` `HUMAN_CAPABILITIES` / `AGENT_CAPABILITIES` / `MCP_CAPABILITIES` | 只有 root+shell 有 `shutdownHost`/`humanTerminalInput`；MCP 有 `mcpProjectHint` |
| 身份解析 | `host/client-identity.js:68` `resolveClientIdentity({scope, record, claimedKind})` | 项目令牌有效 kind 恒等于登记记录；body `client.kind` 只作展示 |
| 分派顺序 | `host/actions.js:2082` `runRequest`；`:2125` identity；`:2132` MCP project hint | 令牌→参数→scope→identity→MCP 收紧→handler；debug 动作应走同一入口 |
| 壳专用分派 | `host/actions.js:2223` `dispatchShell`；`:2232` `handlesShell`；`host/host-server.js:412-418` | `devices.list/state` 的 `entries:['shell']` + `requires:{humanTerminalInput:true}`；可作为 debug 面板只读投影的模板 |
| 设备能力声明 | `host/drivers/device-projection.js`（`requires`） | 运行期能力检查；`defineCapability` 的 `requires` 由 `invokeCapability` 统一比对 |
| 测试 | `test/client-identity.test.mjs`（8 条）；`test/device-shell-entry.test.mjs`（5 条）；`test/host-lock.test.mjs` | 伪报 shell、root/项目令牌、MCP 收紧、审计 verified actor |

**复用方式**：debug 动作直接作为 `row.run` 挂到分派器，读取 `ctx.identity/capabilities/scope`；只读面板可考虑 `entries:['shell']` 能力，但 Agent 访问不能靠 `entries` 授权，必须另有公开动作或内部动作。

**不可复用/缺口**：`devices.*` 现在只允许 shell；`getSession` 不是 kind 限制（§4.9）；没有 `debug` 的 capability/权限声明。

### 4.2 F2 取消链、期限与单终态

| 入口 | 位置 | 说明 |
|---|---|---|
| 操作登记表 | `host/operation-registry.js:17` policies；`:23` begin kinds；`:91` `createOperationRegistry` | 同号进行中/已知终态/参数摘要；`abortable` vs `finish` |
| 分派器上下文 | `host/actions.js:2048-2068` context；`:2156` begin；`:2200` finalResult/settle | `operationId/signal/deadlineAt/cancelRequested` 已注入所有动作（含内部动作） |
| 终态信封 | `host/operation-result.js:162` `cancelledResult`；`:173` `deadlineExceededResult`；`:133` `failure` | 复用 `session/aborted`，不新增码族 |
| HTTP/请求取消 | `host/host-server.js:127` `requestOperationOf`；`:394/500` `/rpc` `/mcp` | `aborted` / 响应未写完 `close` → signal.abort；头 `x-skylight-operation-id`/`x-skylight-deadline-at` |
| 壳取消 | `shell/preload-kernel.mjs:101-179`；`shell/main.mjs` 的 RPC 取消/期限路径；`shell/bridge.mjs`；测试 `test/shell-rpc-cancel.test.mjs:216/241/253` | requestId、cancel 通道、deadline、sender 销毁 |
| MCP 取消 | `mcp/host-client.mjs:80-111`；`mcp/proxy.mjs:619-666` | 每次请求 `AbortSignal.timeout`；`notifications/cancelled` → inflight controller |
| 测试 | `test/operation-lifecycle.test.mjs` 7；`test/shell-rpc-cancel.test.mjs` 6；`test/mcp-cancel-deadline.test.mjs` 4 | 取消到服务、定时器/监听归零、单终态、重放不重跑、烧录安全点 |

**复用方式**：debug 的每个动作自动继承；对 `reset/load` 是否用 `finish` 策略、取消后是否等 OpenOCD 命令返回，D1/D2 需明确（正式设计要求“延迟响应、只结束一次”）。

**不可复用**：`serial.flash` 的 `finish` 语义只针对 esptool 写闪存；不能把 OpenOCD 子进程当成“写闪存”来粗暴中断。忽略 signal 的处理器没有强制终态（1B 已知非阻断）；debug 工具进程崩溃/超时需要额外的进程回收路径。

### 4.3 F3 烧录输出有界（可借鉴，不可当调试 job）

| 入口 | 位置 | 说明 |
|---|---|---|
| 尾巴/回包上限 | `host/flash-tool.js:21` `MAX_OUTPUT_BYTES=8 KiB`；`:29` `STREAM_TAIL_CHARS=64 KiB` | 外围有界尾巴、最终回包 8 KiB |
| 有界文本 | `host/flash-tool.js:211` `createBoundedText`；`:378-412` 流式累计/省略计数 | 保留实时 `onStdout/onStderr`，不无界 `+=` |
| 增量字段 | `:247` `createProbeFieldScanner`；`:539` `runProbe` | 跨 chunk 半行 ≤8 KiB；字段开头也能解析 |
| 省略计数 | `:612-620` `outputOmittedChars`/`outputStreamRetainedChars` | 只增字段，不改旧结果 |
| 测试 | `test/flash-output-bounds.test.mjs` 5；`test/flash-tool.test.mjs` | 64 KiB/8 KiB/240 KiB 流式/小输出/静态输出 |

**复用方式**：OpenOCD stdout/stderr 也必须有界；可借鉴“有界尾巴 + 实时流 + 省略计数”，但调试日志应使用 `LogRingBuffer`/现有私有流，而不是复用 `flash-tool` 的 job 模型。

**不可复用**：`serial.flash` 的 `withFlashSuspended`/esptool 参数/烧录计划/偏移语义；旧稿也明确调试面不复用这套 job 模型。

### 4.4 F4 传递背压

| 入口 | 位置 | 说明 |
|---|---|---|
| 壳桥额度 | `shell/frame-flow.js:27/32` `STREAM_FLOW_LIMITS`（4/16 帧 ×256 KiB）/`EVENTS_FLOW_LIMITS`（2/8 帧）；`:63` `payloadByteLength`；`:135` `FrameCredit` | 按订阅、UTF-8 字节计；高/低水位 |
| 主进程限流/重订阅 | `shell/main.mjs:991` `recordStreamGap`；`:1031` `deliverCredited`；`:1093` `attachCarrier`；`:1142` `resubscribeStream`；`:1155/1225/1233` subscribe/unsubscribe/ACK | 流到限只丢 data/二进制；控制帧照送；ACK 回低水位重订阅取 snapshot/screen；events 1013 断开 |
| preload ACK | `shell/preload-kernel.mjs:62/101/119/124` | 每帧交给监听器后回 `{subscribeId, bytes}`；关闭 `closeOnce` |
| Host 源头回压 | `host/read-backpressure.js`；`host/stream.js`（`DroppedLineLedger`） | 消费者停摆时暂停串口读取；Host 8 MiB 兜底 |
| 测试 | `test/shell-subscribe-backpressure.test.mjs` 7；`test/shell-subscribe-lifecycle.test.mjs` 5；`test/stream-backpressure.test.mjs`；`test/source-backpressure.test.mjs`；`test/log-render-budget.test.mjs` | 不 ACK 有界、A/B 隔离、UTF-8、SSH 二进制可丢、100 次开关回基线 |

**复用方式**：debug 日志若走私有流，必须复用同一套“订阅 + 字节额度 + 快照恢复 + 精确关闭”，不新开全量日志连接；只读状态帧/控制帧不占数据额度。

**不可复用**：`serial-service.subscribe` 是串口/SSH 会话服务；debug 需要自己的 session/stream 投影或按 kind 分支。当前没有 debug 流；旧稿的 `/debugLog/stream` 未实现。

### 4.5 F5 订阅关闭语义

| 入口 | 位置 | 说明 |
|---|---|---|
| preload 订阅号 | `shell/preload-kernel.mjs:101-179` | 每次 events/stream 生成 `subscribeId`；`closeOnce` 幂等、摘 `ipcRenderer` 监听、发 `skylight:unsubscribe` |
| 主进程精确关闭 | `shell/main.mjs:1225` `skylight:unsubscribe`；`:1093` `attachCarrier` | 按 sender+subscribeId 只关一条 carrier；同 sender 其它流不受影响 |
| 100 次循环测试 | `test/shell-subscribe-lifecycle.test.mjs:245` | listeners/carriers 回基线 |
| 窗口关闭清理 | `test/shell-subscribe-lifecycle.test.mjs:327`；`shell/main.mjs` `cleanupSender` | 导航/销毁/退出收尾 |

**复用方式**：debug 实时日志流/状态订阅沿用同一生命周期；D1 应把 debug 订阅也纳入 `subscribeId`/ACK。

**不可复用**：debug 的 OpenOCD 子进程、探针占用、目标状态需要在 DebugSession 自己的 `close()` 里收尾，不能只靠 IPC carrier 关闭。

### 4.6 F6 持久化水位

| 入口 | 位置 | 说明 |
|---|---|---|
| 水位字段 | `host/log-archive.js:728` `SessionLogWriter.stats()`：`configuredFsyncInterval/lastDurableAt/durabilityLag/inFlightBytes/linesAccepted/linesPersisted/linesDurable` | `durabilityLag` 实测落后，不是配置；`inFlightBytes` 含队列+在途批+已写未 sync |
| 批次预算 | `:146` `MAX_PERSIST_BATCH_BYTES=256 KiB`；`:1063` `#takeBatch`；`:1289` `#lastDurableAt` | 整行切批，批边界安全串行点；sync 不与 write 并发 |
| 会话状态 | `host/serial-session.js:517` `getPersistenceStats()` | 原样带出新字段，旧字段保留 |
| 挂接 | `host/log-persister.js:36` `attachLogPersister` | 打开会话前挂接；失败不阻断会话 |
| 测试 | `test/log-durability.test.mjs` 12；`test/log-persist.test.mjs` 36；`test/raw-bytes.test.mjs` 28 | 慢盘 lag 增长、批次预算、关闭顺序、磁盘满/fsync 失败 |

**复用方式**：debug 日志归档可复用 `SessionLogWriter` 的水位与批次；关闭后 60s 残留预算需要 `lastDurableAt/durabilityLag` 的证据。

**缺口**：`openSession` 的 `kind` 只是 meta；`recordKindOf` 没有 `source:"debug"`（会落 `rx`）；没有 per-session `raw:false`；`getPersistenceStats` 未接公开动作/MCP/UI（2B 已知非阻断 N5）。

### 4.7 F7 驱动能力声明

| 入口 | 位置 | 说明 |
|---|---|---|
| 能力声明 | `host/driver-contract.js:288` `defineCapability`；`:355` `defineDriver`；`:426` `assembleDriverRegistry` | 装配期校验缺字段/重复/非法入口/冻结动作表外名字/不存在的 MCP 工具；返回冻结注册表 |
| 动作行 | `:502` `actionRows()`；`:503` `actionRowFor()`；`host/actions.js:761` `capabilityRow` | 公开动作只需一行 `capabilityRow(ACTION_NAMES.<族>[i])`；参数表与处理器在驱动声明 |
| MCP/前端只读映射 | `:490` `mcpMapping()`；`:487` `frontMapping()`；`host/drivers/serial-port-catalog.js` | 不能新增 MCP 工具；`front` 只读 |
| 生产清单 | `host/driver-catalog.js:21` `DRIVERS`；`:28` registry | 新增同类驱动只改这一处 + 驱动文件 |
| 模拟驱动 | `host/drivers/demo-probe.js` `sim.probe`（`action:null`, `entries:[]`, `mcp:null`） | 默认不可达；只经 `DRIVER_REGISTRY.invoke`；`test/demo-driver.test.mjs` 2 条 |
| 迁移样例 | `host/drivers/serial-port-catalog.js` `ports.list`；`test/ports-differential.test.mjs` 7 条 | 逐字差分、权限/审计零变化 |
| 壳只读能力 | `host/drivers/device-projection.js`；`test/device-shell-entry.test.mjs` 5 条 | `entries:['shell']` + `requires`；`dispatchShell` |

**复用方式**：D1 模拟后端优先用 `defineCapability`/`defineDriver` 注册一个 `sim.debug` 能力（`action:null`/`entries:[]` 或 shell-only），验证生命周期/取消/游标/摘要；真正的 debug 动作需要新动作名或保持内部可达。

**不可复用/缺口**：`action` 必须在冻结 `ACTION_LIST`；`mcp.tool` 必须已存在且映射同一动作——**结构上不能加第 13 个 MCP 工具**；装配期校验在 Host 启动时执行，失败即启动失败；`invoke()` 不跑 `params.checks`（阶段 3 评审非阻断 4），D1 若用 `invoke` 需自己校验或复用 checks。

### 4.8 1A 设备模型与阶段 4 投影（D1 的直接底座）

| 入口 | 位置 | 说明 |
|---|---|---|
| Device/Endpoint/Run | `host/device-model.js:227/264/366`；`OBSERVATION_AXES` `:50`；`controlVerdict` `:423`；`durableIdentityValuesOf` `:439` | Device 身份证据、Endpoint 绑定/generation、Run/证据引用 |
| 六轴观测 | `host/device-observation.js:107` `StateProjection`；`observe/snapshot/disconnect` | TTL/stale、CPU 不许在 target 不可达时报 halted |
| 服务 | `host/device-service.js:144` `addEndpoint`；`:324` `bindDevice`；`:389` `observeSession`；`:490` `attachSessionService`；`:697` `listDevices`；`:715` `deviceState`；`:732` `requireControl`；`:849` `createRun` | N1/N2/N3 加固；控制前复核 binding/generation/target |
| 壳投影 | `host/device-actions.js:39` 内部名字；`:171` 30s 审计窗口；`:197` `recordDeviceReadAudit`；`:376` `recentProjectionOf`；`:438` `DEVICE_SHELL_HANDLERS`；`host/device-read-actions.js:14` | `devices.list/state` shell-only；`recent.feedback/evidenceRef` |
| UI | `client-src/model/device-status-model.js:281` `DeviceStatusModel`；`:20` `DEVICE_STATUS_POLL_MS=2000`；`client-src/ui/device-status.js:192` `renderDeviceStatusSummary` | 现有紧凑摘要；不是 debug 面板 |
| 测试 | `test/device-model.test.mjs` 18；`test/device-actions.test.mjs` 6；`test/device-hardening.test.mjs` 12；`test/device-shell-entry.test.mjs` 5；`test/device-status-ui.test.mjs` 11 | 绑定/歧义/离线/代次/控制/壳入口/摘要 |

**复用方式**：debug.open 可把探针端点按 `kind:'probe'` 登记，关联 device/generation/run/evidence；`requireControl` 可作 H2 控制前复核；`devices.list/state` 的 shell-only 模式可给面板读投影。

**不可复用/缺口**：1A 没有真实探针/目标观测器；`addEndpoint`/`observeEndpoint` 需要调用方给证据；没有 probe 目录、目标 profile、工具进程、资源锁；`requireControl` 目前只检查 target 可达，不检查 probe 轴（1A 自测 §6 遗留）。

### 4.9 可复用/不可复用总表

| 能力 | 可复用入口 | 不可复用点/缺口 |
|---|---|---|
| 身份/权限 | `client-identity.js`、`runRequest`、`requires`、`dispatchShell` | 没有 debug 能力声明；`entries` 不是权限门；项目令牌不能变 shell |
| 取消/期限 | `operation-registry`、`runRequest` context、HTTP/MCP/壳取消 | 忽略 signal 的处理器无强制终态；debug 工具进程回收未实现 |
| 烧录有界 | `flash-tool` 的 bounded tail/增量扫描 | `serial.flash` job 模型/esptool/withFlashSuspended 不用于 debug |
| 背压 | `frame-flow`、`shell/main`、`preload`、`stream/read-backpressure` | debug 流/订阅不存在；不能新开全量日志连接 |
| 关闭 | `closeOnce`、`unsubscribe`、`SerialSession.close` | DebugSession/OpenOCD 子进程/探针释放未实现 |
| 持久化 | `SessionLogWriter`、`attachLogPersister`、`getPersistenceStats` | `source:"debug"`→`sys`、`raw:false`、debug kind/审计未接 |
| 驱动声明 | `defineCapability`/`defineDriver`/`assemble`/`invoke`/`DRIVERS` | 冻结动作表、MCP 工具不可新增、`invoke` 不跑 checks |
| 设备模型 | `DeviceService`/`StateProjection`/`requireControl`/壳投影 | 真探针/目标观测器、probe 租约、目标 profile 未实现 |
| 会话 | `SessionRegistry` 的 kind 扩展点、`byKind/active/sessionOfKind` | 只支持 serial/ssh；`getSession` 取任意 kind；`listSessions` 未知 kind 回落 serial |
| 日志/审计 | `HostAuditLog`、`recordBestEffort`、`LOG_RECORD_KINDS` | 无 debug 动词/sessionType/details 键/错误前缀 |

---

## 5. MCP 12 KB 当前占用与余量（口径清楚）

### 5.1 口径

- 数据源：`host/mcp-face.js` 的 `TOOLS`（唯一工具面定义；`:104` 起始，`:327` `TOOL_ACTIONS`）。
- 序列化：`JSON.stringify(TOOLS)`，UTF-8 字节。
- 守卫：`test/mcp-face.test.mjs:423-437`：单条描述 ≤1200 字符；`JSON.stringify(TOOLS)` ≤ `12 * 1024 = 12,288` 字节。
- `host/mcp-face.js:78` 注释写“每个工具 ≤900 字符”，实际守卫是 ≤1200；本报告以守卫为准（900 只是旧稿目标）。
- 工具：`node scripts/debug-d0/mcp-budget.mjs`（只 import `TOOLS`/`withProject`，不启动 Host、不写文件），输出 `deliverables/evidence/debug-d0/mcp-budget.json`。

### 5.2 当前数字（af059f4）

| 项 | 值 |
|---|---:|
| 工具数 | **12** |
| `JSON.stringify(TOOLS)` | **11,791 B** |
| 守卫上限 | **12,288 B** |
| 余量 | **497 B（4.04%）** |
| 最长描述 | `serial_raw_read` **887 字符 / 889 B** |
| 描述硬上限 | 1,200 字符 |
| 全部描述字符合计 | 5,267 |
| 全部 `inputSchema` 字节合计 | 5,738 B |

### 5.3 第 13 个 `debug` 工具的假设性增量（不是候选实现）

按旧稿 §5.2 的 12 action 合并 schema（`schemaBytes = 1,073`），条目 JSON 字节与总字节：

| 假设条目 | 条目 B | 加现有 12 工具 | ≤12,288？ |
|---|---:|---:|---|
| 空描述 + 完整 schema | 1,121 | 12,912 | 否 |
| 400 字符描述 + 完整 schema | 1,521 | 13,312 | 否 |
| 900 字符描述（旧稿目标）+ 完整 schema | 2,021 | 13,812 | 否 |
| 1200 字符描述（硬上限）+ 完整 schema | 2,321 | 14,112 | 否 |
| 仅 `action`、无 action 参数声明（不可用实现，仅下界） | 349 | 12,140 | 是（余 148 B） |

**结论**：在参数必须由 schema 校验（不能用自由字符串逃避校验）的前提下，**第 13 个 `debug` 工具无法在 12 KB 内交付**；空描述都不够。唯一塞得进的“仅 action”方案没有 action 级参数声明，不符合正式设计。

### 5.4 与正式设计/长期架构的一致性

- 正式设计 v1.0：保留当前 MCP 总预算守卫；放不下先缩短重复描述、共用枚举、按项目协商能力、重新列出工具；无法满足时保留模块内部契约，公开 MCP 项单列未通过；**不能擅自上调守卫**。
- 长期架构与差异表：12 KB 默认不放宽，16 KB 提议不采纳为默认；任何例外需单独评审、有测量依据。
- 旧稿 §5.3 的“16 KB”建议**不采纳**；旧稿的 13 工具/0.4.0 也未落地。
- **D0 结论**：当前 497 B 余量不足以新增 debug 工具；D1/D2 若需要公开 MCP 入口，必须先做压缩/按需发现并重新测量，或把公开项列为未通过；不要改 `test/mcp-face.test.mjs` 的守卫来绕过。

---

## 6. 性能 / GPU 约束（日志视口、设备卡、内存预算）

### 6.1 可复用套件

- `scripts/runtime-perf/`：Windows + Electron 44.12.2 + 真 Host/壳/前端；六场景（持续并读 1000、突发 1000、Agent 停读 3000、观察 WS 停读 3000、Agent 重连 200、模拟烧录恢复 100），每轮 8300 行；A/A 短测 + AB/BA/AB 三对；离线 `validate/summarize/recompute/negatives`；证据含 manifest、逐轮原始 JSON、截图、SHA256。
- `scripts/runtime-gpu-diagnose/`、`runtime-gpu-log-viewport/`、`runtime-gpu-card-validate/`：A/B 快照、GPU 私有/专用/共享、renderer/整树、rAF/空白帧、DPR/窗口尺寸固定条件；证据格式可复用。
- 约束：不改原六场景计时口径；新场景只叠加调试行为；A/B 快照各自独立，禁止借用安装版 Host；记录实际加载文件/进程归属/工具哈希/窗口像素/DPI/图形后端/配置摘要（正式设计第 8 页）。

### 6.2 现有产品实测（作为基线，不是调试模块收益）

| 来源 | 关键数字 | 对调试面板的含义 |
|---|---|---|
| `U-架构整改性能复测-报告.md` §1 | 空闲整树中位 A 340.39 → B 426.95 MiB（+86.56 MiB，+25.4%，配对 +83.95/+87.41/+83.94）；逐进程只定位到 GPU（三对 +88.02/+85.97/+87.22）；Host 自身中位 -4.59 MiB；突发段末 GPU 反转（B 低 2.5–3.4） | 不能把空闲 GPU 回归归因于调试模块；调试候选必须与固定 B 基线比；现有 GPU 档位跳变/初始化时点会干扰小增量结论 |
| 同上 | 持续并读整树 554.52 → 566.03 MiB（+11.51，+2.1%）；WS P50/P95 32/47 ms；MCP P95 6.39→6.41 ms（未检出稳定差异）；持续 DOM P50/P95 71/144 vs 71/144 | 调试控制面/日志面不能拖慢串口既有路径；D3 必须用同场景测量 |
| `U-GPU内存专项定位-报告.md` §3–4 | B 冷启动 GPU 193.4 MiB；设备状态摘要卡是 +86.1 MiB 的主要触发条件（隐藏后回到 107.7/A 107.3）；日志视口 +47.9–66.2 MiB；100 行即饱和；停流 60s GPU 仅降 1.6/4.4 MiB；12 MiB 档位波动；具体分配器未测 | **不要为调试新增首屏隐藏卡/额外合成层/常驻刷新**；日志视口本身已有 48–66 MiB 条件增量，调试日志必须复用现有视口/缓冲 |
| `U-GPU日志视口验证-报告.md` 结论 | overscan 0/8/128 的 GPU 私有增量 63.99–65.16 MiB（专用 62.3）对 overscan 不敏感；overscan 128 增加 renderer +24.4 / 整树 +35.5 MiB；overscan 0 无稳定收益；帧 p50/p95 16.7/16.8 ms、空白帧 0；建议保留默认 8，不改产品 | **保持默认 overscan 8**；调试日志不要加大预渲染行数；若加调试日志视口，必须用同一固定内容/字体/轨迹测量，不能只报 GPU 单项 |
| `U-GPU设备卡首绘验证-报告.md` 结论 | loading 只在 DOM 存在 52.7–73.7 ms（中位 54.0），loading 区间 Paint=0、rAF loading 帧=0；首张卡片 Paint 已是稳定态；首绘后 Layout=0；不做候选 | **不要为调试加“加载中”隐藏中间态**；调试事实应在现有摘要/详情区域按需出现，首屏保持稳定一次绘制 |
| 正式设计第 7–9 页 | 未用：Host ≤2 MiB / 整树 ≤8 MiB / 首屏新增 ≤30 ms；活跃：Host ≤8 MiB / 含工具整树 ≤64 MiB / 静止 CPU ≤1 pp；关闭 60s：子进程/监听/占用/订阅/计时器/在途回调为 0，整树残留 ≤8 MiB、Host ≤2 MiB；控制帧 64 KiB、工具日志尾巴 256 KiB、内存读 64 B/1 KiB、控制请求在途 1/等待 8、关闭目标 3 s | D0 只登记；D3 用三态实测校准；这些是建议限额，不是已达成 |

### 6.3 对调试面板/日志视口的可用结论

1. **首屏保持原样**：不新增隐藏调试卡、独立画布、常驻刷新；调试事实放现有状态行/日志/详情，按需读取。设备摘要已有 2s 轮询；调试不要在该轮询里叠加探针/目标读取。
2. **日志视口复用**：默认 overscan 8；不要加大预渲染行数；调试日志与串口日志共用现有虚拟视口/缓冲/滚动锚定；如果新增调试行源，只增行源不新增第二套视口。
3. **控制与日志分离**：OpenOCD stdout/stderr 走有界缓冲/归档，不阻塞 Tcl RPC；慢窗口不得阻塞工具输出；日志尾部 ≤256 KiB（正式设计建议）；溢出显式报告丢失。
4. **内存预算分层**：未用/枚举/活跃/关闭后四态分别测量；调试工具进程按所有权计入整树；不能把“可回收缓存”当收益，也不能把 GPU 两套账相加。
5. **不要用 GPU 开关做产品修复**：`--disable-gpu-rasterization`/`--disable-gpu-compositing` 只能用于归因；正式设计也禁止。
6. **D3 复跑**：A/A 短测 → AB/BA/AB 三对 → 打开静置 60s、既有串口并读、显式发现、模拟调试、关闭后静置 60s；10 次快速开关；记录首屏/峰值/稳定值/关闭残留；负例（错版本、无动作、漏日志、遗留子进程、未释放订阅、模拟冒充实机）必须被校验器拒绝。

---

## 7. 缺口、风险、无板可做/不可做

### 7.1 无板可做

| 可做 | 说明/入口 |
|---|---|
| 只读代码/文档审计 | 本报告 §2–§6；不启动 Host |
| 运行时导出面核对 | 导入 `protocol.js`/`mcp-face.js`/`driver-catalog.js`/`actions.js`，核对 41/15/12/驱动/能力（`runtime-surface.json`） |
| MCP 预算计算 | `scripts/debug-d0/mcp-budget.mjs`；497 B 余量、假设性增量 |
| OpenOCD 候选文件/哈希/版本/脚本检查 | `scripts/debug-d0/openocd-inventory.sh`；`--version`；不连探针 |
| 假进程/模拟后端 | F7 `defineCapability`/`defineDriver`；`sim.probe` 先例；D1/D2 |
| 夹具 UI/交互 | 现有 `scripts/u36/capture` + 假 Host；阶段 4 已用；D1 可复用 |
| 性能方法演练 | `scripts/runtime-perf` 的离线校验/重算/负例；D3 |
| 静态守卫/差分测试 | `driver-contract`、`ports-differential`、`architecture` 等；不碰硬件 |

### 7.2 无板不可做

| 不可做 | 原因/边界 |
|---|---|
| 连接/打开探针、目标、ST 板、真实串口/SSH | 无板、无授权；红线 |
| USB/COM 枚举、探针识别、probeId 实证 | 需要真实 USB/PnP；D0 未做 |
| OpenOCD `init`/`examine`/`reset`/`halt`/`resume` | 会接触目标；D0 只做 `--version` |
| 读寄存器/内存、写内存、load、flash | 会改变/读取目标；未授权 |
| U5A5 支持、HLA/secure、attach 副作用、目标状态不变 | 需 NUCLEO-U5A5ZJ-Q 板载 ST-Link；H0–H2 |
| 稳定版 Host/安装版/真实用户数据 | 红线；未进入 `stable-install` |
| 真实性能/GPU 测量 | D3 才能用隔离 Windows 环境；D0 只引用既有报告 |
| 真实 MCP Agent 握手/真实 Electron 交互 | 需要真实 Host/壳；D1/D3 再验 |

### 7.3 缺口/风险清单

| ID | 缺口/风险 | 证据 | 影响 | D1 前处理 |
|---|---|---|---|---|
| G1 | 没有 debug 动作/会话/工具/适配器 | `host/protocol.js:87`；`host/mcp-face.js:52`；仓库无 debug 模块 | 旧稿不能当交付；D1 从零接 | 正式设计/D1 任务明确最小切片 |
| G2 | MCP 12 KB 只有 497 B 余量 | §5；`test/mcp-face.test.mjs:423` | 第 13 个工具放不下 | 压缩/按需发现/公开项未通过；不改守卫 |
| G3 | 会话种类只有 serial/ssh | `host/session-registry.js:16`；`host/serial-service.js:23`；`getSession` 取任意 kind（`:660`）；`listSessions` 未知 kind 回落 serial（`:515`） | debug 会话会误入 serial 路径 | 先定 kind/投影/查询收紧；不要靠调用点谓词 |
| G4 | 日志映射没有 debug | `host/log-archive.js:53/266`；`openSession` 无 per-session `raw:false`（`:1617`） | debug 行会落 `rx`；raw 可能多写 | 契约决策：`source:"debug"`→`sys`；是否 raw；不新增 `s` 值 |
| G5 | 审计没有 debug 词汇/键 | `host/host-audit.js:54/103/124/133` | 无法记录 probe/target/address/bytes/mode；`sessionType` 无 debug | 评审扩展白名单/字段；仍用 `recordBestEffort` |
| G6 | 错误族没有 `debug/` | `host/operation-result.js:25/50` | 新错误码只能借现有族或新增族 | 专家/评审决定；不要入口自己 `startsWith` |
| G7 | 没有设备操作锁/probe 租约 | 仓库无 `device-operation-lock.js`；仅 `withFlashSuspended` | flash 与 debug 控制并发无仲裁 | 按正式设计“探针独占/目标控制分别仲裁”设计 |
| G8 | 没有探针目录/目标 profile/真实观测器 | 1A 只有 `DeviceService` 夹具；无 `probe-catalog.js`/`debug-targets.js` | `debug.open` 无法真实识别目标 | D1 模拟后端；H0/H1 实板再验 |
| G9 | OpenOCD 候选非基线且脚本有目标写入 | §8；`stm32x5x_common.cfg:95-102`；`stm32u5x.cfg:17-56` | 不能声称默认无扰；版本/许可/行为未固定 | 专家选定发行包；D2 隔离/假进程；H1 前评审副作用 |
| G10 | 现有 GPU 空闲回归/档位跳变 | 性能报告 §1；GPU 报告 §4/§7 | 小增量易被噪声掩盖 | D3 固定基线/A/A/三对；不把调试当唯一原因 |
| G11 | 文档计数漂移 | `app/services.mjs:2` 写 39 个动作；实际 41 | 评审/实现依据可能失真 | D1/D3 顺手改文档；D0 不改产品 |
| G12 | 旧稿与正式设计冲突 | 旧稿 16 KB/13 工具/53 动作；正式设计 12 KB/分段/不挤占 | 直接照旧稿会撞守卫/冻结契约 | 以正式设计为准；D0 §2.6 |
| G13 | 候选搜索不完整 | 全 C 递归 `where` 超时；未进 `stable-install` | 可能漏掉 xpack/其他构建 | 请专家给权威路径/附件 |
| G14 | 真实 OpenOCD 运行期副作用未测 | 只做 `--version`；未跑 init/target config | 端口/文件/USB 行为未知 | D2 隔离假进程；真工具只在隔离条件 |
| G15 | `getSession` 非 kind 限制 | `host/serial-service.js:660` 返回任意 kind；`sessionOf` 默认非 ssh 走它 | debug 会话可能被 serial 动作误取 | 新增 debug 前收紧为 `sessionOfKind` 或按 `sessionType` 分派 |

### 7.4 与稳定版/1B WIP/安装线的边界

- **稳定版**：冻结 main `af059f4`；稳定版打包/安装由另一 worker 在 `stable-install` 进行，本线未进入、未修改、未启动/连接其 Host、未覆盖安装、未调用安装版；不合入稳定版。
- **1B WIP**：`seasnake` 工作区与 `arch-v1-batch1b` 设计未改动；旧调试 MVP 文档未改；正式设计 v1.0 作为新输入。D1–D3 另行派工，本 D0 不进入开发。
- **安装线**：未重新打包、未改 `app.asar`；当前安装版仍不含 1A/阶段 4 代码（阶段 0 记录）；OpenOCD 未内置。D0 不承诺安装包成本。
- **数据/设备**：未读写真实用户数据、串口、SSH、探针、板；未烧录；未改驱动/注册表/PATH。

---

## 8. OpenOCD 候选构建核查（只读，不安装）

### 8.1 找到的候选

| 项 | 值 |
|---|---|
| 路径 | `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe` |
| WSL 路径 | `/mnt/c/Espressif/tools/openocd-esp32/v0.12.0-esp32-20240318/openocd-esp32/bin/openocd.exe` |
| 字节数 | **4,131,328 B** |
| SHA256 | `46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878` |
| 文件类型 | PE32 executable (console) Intel 80386, for MS Windows |
| 版本输出 | `Open On-Chip Debugger v0.12.0-esp32-20240318 (2024-03-18-18:26)`；`Licensed under GNU GPL v2` |
| 来源标识 | ESP-IDF v5.2.2 工具目录（`C:\Espressif`）；二进制内嵌构建路径 `/builds/idf/openocd-esp32/_build/...` |
| 与设计基准的关系 | **不是**旧稿/owner 决策的 xpack OpenOCD 0.12.0-7；是 ESP-IDF 的 `openocd-esp32` 构建 |

**结论**：候选存在；但**不能把它当作已批准的发行包**，也不能把“找到候选”当成“U5A5 已支持/默认无扰”。

### 8.2 内置 target/config 列表（候选脚本树）

| 文件 | 字节 | SHA256 | 说明 |
|---|---:|---|---|
| `share/openocd/scripts/target/stm32u5x.cfg` | 1,942 | `9be42cf991b805682822e70abad70cc33655cbbd45306e4d124cc06ac814578c` | U5 家族 target 配置 |
| `share/openocd/scripts/target/stm32x5x_common.cfg` | 4,850 | `8acf7e063860e16a88b6e51f36a568bd678d0871fb59df064a36274db5d9a763` | U5/L5 公共脚本 |
| `share/openocd/scripts/target/swj-dp.tcl` | 1,148 | `aad132008735bbafea3d18a304632c638f0fb99bfc19530c9f577eda2b10410a` | SWJ-DP 辅助 |
| `share/openocd/scripts/mem_helper.tcl` | 1,021 | `01794a37e9a8bdc20e2304ee64e9d70549c0872f5f6c40fa032a165bcbba1fd2` | 内存辅助（scripts 根） |
| `share/openocd/scripts/interface/stlink.cfg` | 714 | `faca6579e747179bae4c24cbce11296da54fa1ba0b939fea687ebb773dad9cff` | **HLA** ST-Link |
| `share/openocd/scripts/interface/stlink-dap.cfg` | 769 | `3ba77e7fd28e90d4fd04833e234a3b36fd961d56bf7c8c0fcbdc8c8e49ddc0d1` | `st-link`/dapdirect ST-Link |

**Include 链**（实际递归）：

```text
target/stm32u5x.cfg
  -> target/swj-dp.tcl
  -> mem_helper.tcl（scripts 根）
  -> target/stm32x5x_common.cfg（无 source [find]）
```

**布局差异**：

- 候选是 OpenOCD 0.12 的扁平布局：`target/stm32u5x.cfg`，引用 `target/stm32x5x_common.cfg`（下划线）。
- 正式设计引用的上游 master 是 `target/st/stm32u5x.cfg`，引用 `stm32x5x-common.cfg`（连字符）；候选没有 `target/st/` 子目录，也没有连字符文件名。
- 候选**没有** `target/cortex_m.cfg`（只有 `vd_cortex_m.cfg`，Cadence 虚拟调试接口）；旧稿 Phase 1 的 `target/cortex_m.cfg` 不能直接用于这个候选。
- 候选没有 NUCLEO-U5A5 的 board 配置；`grep -rniE 'u5a5|stm32u5a5|nucleo[-_]u5a5'` 在 scripts 中**无命中**。

### 8.3 U5A5 支持判断

- **家族级**：候选包含 `target/stm32u5x.cfg`，`stm32x5x_common.cfg` 按 STM32U5/L5 公共逻辑创建 Cortex-M33 target（`target create $_TARGETNAME cortex_m`），JTAG/SWD IDCODE 0x0ba04477/0x0be12477，`flash bank` 覆盖 `0x08000000`、`0x0C000000`、`0x0BFA0000`。
- **型号级**：脚本中没有 `STM32U5A5`/`U5A5`/NUCLEO-U5A5 字样，也没有 board 配置；不能仅凭家族脚本声称“U5A5 已验证”。
- **D0 结论**：**候选提供 STM32U5 家族 target 配置；U5A5 型号支持未在候选脚本中显式命名、未实板验证。** 需要 H0/H1 用实际板卡确认（芯片 ID、探针、目标配置、电压、访问权限）。

### 8.4 ST-Link 接口与驱动

- `interface/stlink.cfg`：`adapter driver hla`，`hla_vid_pid` 含 `0x0483:0x3744/0x3748/0x374b/0x374d/0x374e/0x374f/0x3752/0x3753/0x3754/0x3755/0x3757`。HLA 模式在 `stm32x5x_common.cfg:61-63` 打印“The selected adapter does not support debugging this device in secure mode”，并跳过 `cortex_m reset_config sysresetreq`（走 HLA 自己的 reset）。
- `interface/stlink-dap.cfg`：`adapter driver st-link`，同样 PID 列表，注释提供 `dapdirect_jtag`/`dapdirect_swd`/`swim` transport（默认未选）。
- 候选二进制字符串含 `libusb`/`WinUSB`/`WinUsb_*`/`dapdirect_*`/`hla_*`；支持 WinUSB 后端。
- **未验证**：两种接口在 NUCLEO-U5A5ZJ-Q 板载 STLINK-V3EC 上的实际可用性、secure/non-secure 访问、attach 是否改变目标状态。ST-Link 驱动仍要求探针绑定 WinUSB；未安装/改绑驱动。

### 8.5 目标侧副作用（脚本证据）

> 触发语义：这些是 OpenOCD 的 target 事件；`examine-end` 在 target examine 后、`reset-start/reset-init` 在 reset 流程中、`halted` 在目标停住时。D0 未运行这些事件，只读脚本。

| 脚本/行 | 动作 | 副作用 |
|---|---|---|
| `target/stm32x5x_common.cfg:95-102` | `examine-end` | `mmw 0xE0044004 0x00000006 0`：DBGMCU_CR |= DBG_STANDBY / DBG_STOP；`mmw 0xE0044008 0x00001800 0`：DBGMCU_APB1_FZ |= DBG_IWDG_STOP / DBG_WWDG_STOP（停住时停止看门狗计数） |
| `target/stm32u5x.cfg:17-51` | `reset-init` 调用 `stm32u5x_clock_config` | 写 RCC_AHB3ENR/PWR_VOSR/FLASH_ACR/RCC_PLL1CFGR/RCC_PLL1DIVR/RCC_CR/RCC_CFGR1，把 MCU 配到 160 MHz（含电压范围/EPOD booster/等待 PLL 锁） |
| `target/stm32u5x.cfg:53-56` | `reset-init` | `adapter speed 4000`（宿主侧速度） |
| `target/stm32x5x_common.cfg:90-93` | `reset-start` | `adapter speed 480`（宿主侧速度） |
| `target/stm32x5x_common.cfg:104-124` | `halted` | 读 DSCSR `0xE000EE08`；非 HLA 时写 AP CSW（secure/non-secure access）；HLA 下 AP 访问函数是 no-op；打印安全状态 |
| `target/stm32x5x_common.cfg:126-154` | `gdb-flash-erase-start` | 读 FLASH_OPTR `0x40022040`；设置 work-area（仅 GDB flash erase 流程；D1/D2 不走 GDB flash） |
| `target/stm32x5x_common.cfg:156-169` | tpiu `pre-enable` | `mmw 0xE0044004 0x00000030 0`：TRACE_EN/TRACE_IOEN（仅启用 trace 时） |
| `target/stm32x5x_common.cfg:42-44` | 静态声明 | 创建 `flash_ns`/`flash_alias_s`/`otp` flash bank；只有 flash 命令才写 |
| `target/stm32x5x_common.cfg:59/66` | reset 配置 | `reset_config srst_nogate`；非 HLA 时 `cortex_m reset_config sysresetreq` |

**结论**：这个候选**不是“默认无扰”**。即使不做 reset，target examine 也会触发 `examine-end` 的 DBGMCU 写入；使用 reset 还会触发 `reset-init` 的时钟/电压配置。是否可接受、是否要覆盖/禁用这些事件，必须由专家/owner 在 H1 前决定；D0 不能把它写成安全默认。

### 8.6 宿主侧副作用

- 候选目录是一个已解包的便携工具树（`bin/openocd.exe`、`zlib1.dll`、`share/openocd/...`），**没有**安装器/卸载器/服务/计划任务/自动升级脚本；`find` 未发现 `.inf/.sys/.reg/.ps1/.bat/.cmd/*install*/*setup*/*update*`。
- 二进制导入表只有 `KERNEL32.dll`、`USER32.dll`、`WS2_32.dll`、`msvcrt.dll`、`libgcj-16.dll`、`zlib1.dll`；**没有** `advapi32.dll`（注册表/服务常用）、`setupapi.dll`/`newdev.dll`（驱动安装）等；这是“未发现系统级写入接口”的静态证据，不是运行期保证。
- 目录内有 `share/openocd/contrib/60-openocd.rules`（Linux udev 规则，未被候选自动安装）和 `OpenULINK/ulink_firmware.hex`（另一种探针的固件，未使用）。
- 候选目录内**未发现** `LICENSE`/`COPYING`/`NOTICE`；`--version` 声明 GPL v2。若作为随包分发候选，需按正式设计补齐许可证/源码要约/第三方声明（D0 不判断合规）。
- **未测**：运行期是否写文件、是否打开默认端口、是否枚举 USB、是否申请管理员权限、是否加载驱动；`--version` 不会连接探针，但 `init`/target config 未执行。
- **默认端口风险**：候选脚本没有 `bindto`/`telnet_port`/`gdb_port`/`tcl_port` 设置；OpenOCD 默认会开启 Telnet/GDB/Tcl 服务。正式设计要求 GDB/Telnet 显式禁用、不能把端口 0 当可靠禁用；S2 已实测：`gdb_port 0` 会自动开 55347，改为 `disabled` 后运行中/关闭后均无 listener（证据见 S1/S2 报告）。

### 8.7 没做什么 / 不能声称什么

- 未安装/升级/解压/下载 OpenOCD；未改 PATH/注册表/驱动；未连接探针/板；未执行 `init`/`examine`/`reset`/`halt`/`resume`/`read_memory`/`load`/`flash`；未枚举 USB/COM。
- 未证明 U5A5 可用、未证明 attach 不改变目标、未证明 secure 模式可用、未证明 probeId/板载 ST-Link 识别、未证明 Tcl RPC 帧格式/版本兼容、未证明默认端口可安全关闭。
- 未找到 xpack OpenOCD 0.12.0-7；未检索 `stable-install`；全 C 盘递归 `where` 超时（§8.1/readonly-search.md）。如果专家指定的是 xpack 或其他路径，本 D0 的候选结论不适用，需重新核查。

### 8.8 v1.1 ESP32-S3 工具链（只读，未连接）

v1.1 把首验对象改为 ESP32-S3，使用同一 `C:\Espressif` 工具树中的另一套 OpenOCD 脚本：

- OpenOCD 仍是 `v0.12.0-esp32-20240318`（§8.1），但 S3 路径是 `board/esp32s3-builtin.cfg` → `interface/esp_usb_jtag.cfg`（`adapter driver esp_usb_jtag`、`espusbjtag vid_pid 0x303a 0x1001`）→ `target/esp32s3.cfg`（`_CPUTAPID 0x120034e5`，默认双核）→ `target/esp_common.cfg` / `xtensa-core-esp32s3.cfg`。
- 关键脚本点：`examine-end` 启用 semihosting；`gdb-attach` 在特定条件下 `reset halt`；`reset-assert-post` 调 `soft_reset_halt`；`program_esp` 会 `reset init`/`reset run`。连接可能暂停/复位目标，不能承诺无扰。
- 工具链版本：ESP-IDF `v5.2.2-dirty`、esptool `4.14.0`、Python `3.11.2`；Rust esp 工具链 1.100.0-nightly / espflash 4.7.0。产品接收机（RS `receiver`）在隔离副本构建成功（ELF 219,484 B / app 91,424 B）；C `tests/rx_keepalive_test.c` 台架仅备份（app 246,656 B）。SHA256/分区见 S0 报告。
- 当前设备已由 owner 让 COM19 枚举；S1 完成、S2 CPU0 链路成功/CPU1 失败；详细证据在 `deliverables/evidence/debug-d0/s3/toolchain-openocd.md`、`deliverables/U-调试专项-S0-S3首验现场核查.md` 与 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`。

---

## 9. 等 D1 前需要澄清的问题（给专家/协调方）

1. **权威发行包**：D1–D3/H1 用哪个 OpenOCD？旧稿/owner 说 xpack 0.12.0-7，但仓库与常见目录未找到；现有候选是 ESP-IDF `v0.12.0-esp32-20240318`（`C:\Espressif`）。请给出权威包路径/附件或确认可用候选；D0 不下载。
2. **U5A5 target/profile**：候选只有 `target/stm32u5x.cfg`（家族级），没有 U5A5/NUCLEO board 配置，也没有 `target/cortex_m.cfg`。H0/H1 用哪个 target 配置？是否需要 `target/st/stm32u5x.cfg`（上游 master 布局）或板级 cfg？是否需要 `stm32u5x` 的 RAM 范围/entry/ID 表？
3. **ST-Link 接口**：旧稿写 `interface/stlink.cfg`，候选该文件是 HLA（secure 模式不支持、跳过 sysresetreq）；另有 `interface/stlink-dap.cfg`（`adapter driver st-link`/dapdirect）。U5A5 的 H1 用哪一种？是否需要 `transport select dapdirect_swd`？
4. **OpenOCD 配置副作用**：候选 `examine-end` 会写 DBGMCU_CR/DBGMCU_APB1_FZ（调试 stop/standby、停看门狗），`reset-init` 会写 PLL/电压/FLASH_ACR。H1 是否接受这些写入？是否要求在 D1/D2 用 `-c` 覆盖/禁用事件或自定义 cfg？用什么证据证明“连接前后目标状态不变”？
5. **MCP 公开面**：正式设计说保留 12 动作语义、目标只增一个 `debug` 入口，但 12 KB 余量只有 497 B（§5）。D1/D2 是先做“内部/shell-only + 假后端”，还是先压缩现有 12 条描述/按需发现？如果最终仍超，是否按正式设计把公开 MCP 项单列未通过？不能擅自上调 12 KB。
6. **动作/会话/日志/审计/错误码扩展**：D1 是否新增 `debug` 会话种类与公开动作名？`source:"debug"` 是否按旧稿映射到 `s:"sys"`（需改 `recordKindOf`）？`openSession` 是否需要 per-session `raw:false`？`SESSION_TYPES` 是否加 `debug`？`HOST_AUDIT_DETAIL_KEYS` 是否加 `probe/target/address/bytes/mode`？`SERVICE_ERROR_PREFIXES` 是否加 `debug/`？这些都会动冻结/守卫面，需明确批准。
7. **资源仲裁**：旧稿的 `host/device-operation-lock.js`（project 级）未实现；正式设计要求“探针独占与目标控制分别仲裁”。D1/D2 的假后端需要哪一级锁？H1/H2 的 `serial.flash` 与 `debug` 并发规则是什么？
8. **取消/进程生命周期**：debug 的 `halt/reset/load` 是否用 `finish` 策略（像 flash）还是 `abortable`？OpenOCD 子进程超时/崩溃/孤儿回收的界限（只回收自己拥有的进程）如何定义？D2 的“超时后旧回应不污染下一条”用哪种假进程协议验证？
9. **工具隔离条件**：D2 说“具备无硬件隔离条件才检查真工具版本与离线空配置”。当前只有现有 ESP-IDF 候选；D1/D2 是否只用假进程（推荐），真工具 `--version`/空配置在哪个隔离环境做？是否需要单独的隔离 home/临时目录规范？
10. **预算验收**：正式设计第 7–9 页的数字是建议限额；D3 的通过门槛是“三对同向 + 相对固定基线 + 关闭后 60s 零残留”还是另有 owner 门槛？现有产品已有空闲 GPU +86 MiB 回归，调试候选如何与它分离？
11. **文档/计数**：`app/services.mjs:2` 写“39 个动作”，实际 41；旧稿/正式设计的动作/MCP 计数不同。D1/D3 是否允许顺手修正这类文档？D0 未改产品。
12. **实板线**：H0–H2 的板卡修订/手册/勘误版本、NUCLEO-U5A5ZJ-Q 板载 ST-Link 的 PID/序列号/驱动状态、允许的测试固件与授权范围，需在接板前给出；D0 未接板。
13. **v1.1 S3 首验的设备**：当前没有任何 ESP32-S3 COM/`303A:1001` 枚举；请让设备进入可枚举状态并提供/确认端口、USB 物理路径或 MAC。历史 COM18/COM19/COM20 + 两个 MAC，不能唯一确认。
14. **v1.1 接收机固件已确认（记录）**：用 RS `TEVAE_ESP32_RS` 的 `receiver`（产品接收机）；C `tests/rx_keepalive_test.c` 仅台架备份、不写入。RS receiver 已隔离构建（ELF 219,484 B / app 91,424 B）。当前计划 **app-only `0x10000..0x2651F`**：receiver 不引用 `flash_store`/`thermal_base`，现有 C 分区表（factory 0x10000/0x100000）可容纳；不写 RS 分区表、NVS、bootloader、thermal_base。若专家要求写 RS 完整分区布局，需要另行确认并保留 NVS/bootloader。
15. **v1.1 S2/S3 连接影响**：Espressif `board/esp32s3-builtin.cfg` 的 `examine-end` 启用 semihosting，`gdb-attach` 条件 `reset halt`，`reset-assert-post` 用 `soft_reset_halt`；请确认可接受的暂停/复位边界、单/双核确认方式和“无扰”不可承诺的记录口径。

---

## 10. 复跑与证据索引

### 10.1 复跑命令（只读）

```sh
cd /mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0

# 导出面（41/15/12/驱动/能力）
node --input-type=module -e "…"   # 见 runtime-surface.json 的生成命令

# MCP 预算
node scripts/debug-d0/mcp-budget.mjs

# OpenOCD 候选（路径按实际；--version 只读）
scripts/debug-d0/openocd-inventory.sh \
  '/mnt/c/Espressif/tools/openocd-esp32/v0.12.0-esp32-20240318/openocd-esp32' --version

# 目标脚本递归证据
sed -n '1,200p' deliverables/evidence/debug-d0/openocd-u5-scripts.txt
```

### 10.2 证据文件

| 文件 | 内容 |
|---|---|
| `deliverables/evidence/debug-d0/runtime-surface.json` | 实际 41 动作/15 事件/12 工具/内部/shell 动作/驱动/能力 |
| `deliverables/evidence/debug-d0/mcp-budget.json` | 当前 11,791 B、497 B 余量、逐条描述、假设性 debug 增量 |
| `deliverables/evidence/debug-d0/mcp-budget.md` | 口径与结论 |
| `deliverables/evidence/debug-d0/openocd-inventory.txt` | 候选路径/大小/SHA256/`--version`/脚本哈希/接口/布局/副作用扫描 |
| `deliverables/evidence/debug-d0/openocd-u5-scripts.txt` | U5 include 链、关键哈希、`examine-end`/`reset-init`/`halted`/`gdb-flash-erase-start`/tpiu 原文 |
| `deliverables/evidence/debug-d0/readonly-search.md` | 搜索范围、命中/未命中、限制（含 `stable-install` 未进入、全 C 超时） |
| `deliverables/evidence/debug-d0/version-and-boundary.txt` | 分支/HEAD/冻结 main/产品 commit/design-input 哈希/未做事项 |
| `deliverables/evidence/debug-d0/sha256-manifest.txt` | 证据包与交付物的 SHA256 清单（见 §10.3） |
| `deliverables/U-调试专项-S0-S3首验现场核查.md` | v1.1 S0 现场核查、设备/固件阻塞、接收台架构建与恢复记录 |
| `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md` | S1 12 分钟在线观察、chip ID、S2 CPU0 链路/CPU1 失败/GDB 端口与资源复核 |
| `deliverables/evidence/debug-d0/s3/rs-receiver/` | RS receiver 匹配 ELF/app-only/分区表/源/依赖/构建日志（产品接收镜像，未写入） |
| `deliverables/evidence/debug-d0/s3/c-bench-backup/` | C `tests/rx_keepalive_test.c` 台架 app/ELF/源（仅备份，不写入） |
| `deliverables/evidence/debug-d0/s3/recovery/` | C 发送机可恢复 app/full bin |
| `deliverables/evidence/debug-d0/s3/com-presence.ndjson` | 6 分钟 COM/303A 监控（55 次，全空） |
| `deliverables/evidence/debug-d0/s3/source-facts.txt` / `toolchain-openocd.md` | S0 C 工作区/角色/分区/历史端口 MAC 与 OpenOCD 证据 |
| `deliverables/evidence/debug-d0/s3/rs-receiver/source-facts.txt` / `build-manifest.txt` | RS 工作区状态/哈希与接收构建清单 |
| `scripts/debug-d0/mcp-budget.mjs` | MCP 预算只读计算脚本 |
| `scripts/debug-d0/openocd-inventory.sh` | OpenOCD 候选只读清单脚本 |

### 10.3 SHA256 清单

`sha256-manifest.txt` 将覆盖：本报告、`deliverables/design-input/*`、`deliverables/evidence/debug-d0/*`（不含清单自身）、`scripts/debug-d0/*`。生成方式：

```sh
{ find deliverables/design-input deliverables/evidence/debug-d0 scripts/debug-d0 -type f \
    ! -name sha256-manifest.txt -print0 | sort -z | xargs -0 sha256sum; \
  sha256sum deliverables/U-调试专项-D0-可复用入口与缺口.md \
            deliverables/U-调试专项-S0-S3首验现场核查.md \
            deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md; } \
  > deliverables/evidence/debug-d0/sha256-manifest.txt
```

### 10.4 交付边界

- 本报告只新增记录/证据/只读脚本；另在仓库 `.gitattributes` 增加 5 条 `binary` 规则，只为新增的接收/恢复 `.bin` 与匹配 `.elf` 证据（不改产品代码/测试/接口/数据模型/既有性能套件）。
- 未 push/PR、未合入稳定版；分支 `yanen-bohoon/debug-d0` 提交后保持独立。
- D1–D3 未开始；正式专项设计到达后只做 D0 映射，不在本卡进入开发。
