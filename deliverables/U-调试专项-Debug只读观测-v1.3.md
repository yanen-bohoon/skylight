# U · Debug 只读观测界面 v1.3 报告（Electron 线，item 130）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\devicebar-electron`（WSL：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/devicebar-electron`）
- 分支 / 基线：`devicebar-electron`；接手基线 `9e56f9292ec116fbcf8780796ad3d7c3ef31d7c1`，先以 `3c311ace925c31c6ae59a122b56217dff829e34e` 保存上一 worker 的 WIP checkpoint，再在其上完成。
- 依据：`deliverables/design-input/明窗-Debug只读观测界面-v1.3.md`、v2.0 五工具契约/A1–A8、item 128（设备摘要栏移除/右栏入口）、item 131（旧 D1/D4 人工调试入口清理）、`docs/ARCHITECTURE.md` 评审约定。
- 范围：只改本工作区窗口侧只读观测（三处展示 + 四场景）与证据工具；未改 Host 五工具/授权/快照契约，未接真机、未跑真实 OpenOCD、未打开真实串口/SSH、未 push/合 main/打包/安装，未碰 `debug-d0`、`rune-recon`。
- 证据：`deliverables/evidence/v13-readonly/`（8 张真 Electron 截图 + 报告、UI/MCP/归档对照、零请求调用快照、入口审计、定向/全量测试原文、变异、编码、12KB）。

## 1. 改动摘要

| 文件 | 改动 |
|---|---|
| `client-src/model/device-status-model.js` | 新增只读过程记录模型：按 operationId 合并重复采样/阶段推进，无操作号时按动作/阶段/时间/快照/文本哈希稳定区分；每条记录保留 Host 已有字段（action/phase/core/restore/snapshot/stop/evidenceRef/generation/runId），每设备上限 64 条。新增 `paneDebugStopStateOf`（停止中/清理完成/清理未确认/恢复未确认/未知）与每会话唯一「正在阅读」键 `toggleReadingRecord`（纯本地，不发 Host 请求）。 |
| `client-src/ui/device-status.js` | 新增 `renderPaneDebugRecords`：所属会话 pane 内的过程记录 + 原生 details 就地展开的只读现场。现场逐项显示时间/核/停止编号/完整性/恢复/来源/证据引用，源码位置、变量/插桩值、寄存器原值与位域、复验条件/结果/异常等窗口读通道不提供的项**如实标未采集/未提供/已过期/已淘汰**，不伪造值。停止/清理三态在标题与现场分开显示；chip/hint/record/scene 增加 `data-dsh-debug-session` / `data-dsh-debug-generation` 关联属性。 |
| `client-src/ui/terminal-view.js` | 在所属会话 pane 的终端时间线上方挂过程记录；SSH 终端模式保持原样，不新增高度。 |
| `client-src/ui/panel.js` | 展开/收起记录只调用 `PaneDebugStatusModel.toggleReadingRecord`（本地阅读键），不触发刷新。 |
| `client-src/lib/i18n.js` | zh/en 对称新增过程记录/只读现场/停止三态/缺口文案与「调试会话/代次」字段（记录标签由「调试中」改为「调试操作」，避免把历史操作误读成当前状态）。 |
| `client-src/lib/panel-css.js` | 过程记录与只读现场样式；收起时紧凑，展开时最高 `min(60vh, 560px)`，不再把源码/缺口区挤进 240px 滚动条。 |
| `client.js` | `node scripts/build-client.mjs` 重建（生成区与源码一致）。 |
| `test/v13-readonly-observation.test.mjs` | 新增 10 项离线回归：记录合并/上限、阅读键与新事件不抢占、停止三态、现场字段与缺口/过期/淘汰、复验缺口、无人工按钮、窗口关闭/重开不改调试状态、真挂载层（jsdom + React + 真 `client.js`）展开/收起零请求、真 `debugTools` + 假 OpenOCD 的窗口只读隔离与 UI/MCP/归档同 operationId 对照。 |
| `scripts/v1.3-readonly-observation/scenarios.mjs` | 四场景 8 个真 Electron 剧本：S1 未发起/回看旧现场、S2 全程无人点击双栏、S3 结束后查看/新事件不抢占、S4 停止中/清理完成/恢复未确认。 |
| `scripts/v1.3-readonly-observation/mutations.mjs` | 6 条生产行为变异：窗口发起调试、人工停止按钮、展开触发补读、新事件覆盖阅读键、伪造寄存器值、停止冒充完成。 |
| `test/v13-readonly-crosscheck.mjs` | 证据辅助：真 `debugTools` + 假 OpenOCD，输出 UI/MCP/归档同 operationId 的字段对照 JSON（不参与 `npm test` 的 `*.test.mjs` 收集）。 |
| `scripts/u36/capture/main.mjs`、`steps.mjs` | 证据工具扩展 `hostCalls` 步骤：只记录当前剧本主机调用快照，不产生新请求；其余行为不变。 |
| `docs/MCP-TOOLS.md` | S11 增补 v1.3 item 130 只读过程记录/现场口径（窗口仍零 `debug.*`）。 |
| `deliverables/U-调试专项-Debug只读观测-v1.3.md`、`deliverables/evidence/v13-readonly/*` | 本报告与证据。 |

Host 侧行为 0 改动：`host/`、`app/`、`mcp/`、`shell/` 无 diff（`docs/` 仅说明）。窗口仍只调用 `devices.list` / `devices.state` 两个既有只读设备投影。

## 2. 三处展示

### 2.1 当前状态

- **左卡/树**：仍是会话名称 + 连接状态（`S1-IDLE` 两行 `human · LoRa 发送/接收 · COM18/COM15` + 在线圆点）；没有调试/烧录/CPU/证据按钮。
- **右栏终端**：没有调试反馈时过程记录不渲染，日志吃满高度（`V13-S1-IDLE` s1 日志 **748px**；`V13-S2-NO-CLICKS` 接收端 s2 无记录，日志 **736px**）。有调试时只在所属 pane 标题行保留「调试中」details，不额外占行。
- **局部提示**：等待/命中断点/恢复运行失败/状态未知沿用 item 128 的四类；v1.3 新增停止中/清理未确认/恢复未确认三态。正常/清理完成后自动收起（`V13-S3-AFTER-END` 结束后 pane 无 chip/hint；`V13-S4-CLEANUP-COMPLETE` 无提示）。
- **短暂采集只留事件**：成功 capture 不新增局部提示行，只在过程记录留一条；当前会话仍开着时标题行显示「调试中」（会话状态），关闭后立即收起（见 §3 S3）。
- **关联**：按会话端点（`locator`/`bindingEvidence` 与 `path`/`stableId` 逐字相等）匹配设备，不按当前焦点；双栏只挂发送端（`V13-S2` s1 有 4 条记录、s2 为 0）。chip/hint/record/scene 带 `data-dsh-debug-session` 与 `data-dsh-debug-generation`；现场显示「调试会话/代次」（剧本 `dbg-lora-tx` / `1`）。

### 2.2 过程记录

- 沿用现有终端时间线：记录区挂在所属 pane 的日志视口上方，不写入设备原始字节，也不新增第二套日志文件/常驻扫描。
- 一条记录 = Host 已有的一次调试反馈：时间、动作、阶段、operationId、core、restore、停止/清理标签、过期/失效；成功 capture/resume 等不重复刷屏。
- **重复采样合并**：同一 operationId 的阶段推进/重复轮询更新同一条（单测：`waiting → succeeded` 只 1 条；关闭后重复读取仍 2 条）。
- 记录按 Host `observedAt` 升序；每设备最多 64 条，超出丢最旧；会话/设备消失时清理窗口侧缓存。
- 烧录日志/进度走原路径（`serial.flash` 的 flash 行与进度），未改；T2 的串口/SSH 回归 82/82 通过。

### 2.3 只读现场

- 点击一条记录用原生 `<details>` 就地展开：时间/核/停止编号/停止原因/完整性/恢复结果/来源/证据引用/前后状态；停止类记录另列停止/清理状态与清理结果。
- 源码位置及上下文、已采变量与插桩值、硬件寄存器原值与位域、复验条件/结果/异常：窗口只读通道 `devices.state.recent.feedback` **不携带**这些内容（快照正文只在 Host，经 MCP `debug_inspect.read` 读取）。界面按 v1.3「未采集/无法匹配/过期/未知如实显示」逐项标注，不伪造十六进制值/变量名/verdict；快照过期/淘汰分别标「已过期/已淘汰」。
- 复验（`debug.experiment`）记录列出条件/结果/异常相关现场缺口，并保留证据引用供回看。
- **新事件不抢占**：阅读键只存在窗口模型；新记录默认收起，正在阅读的旧记录保持展开且内容仍是旧 operationId/snapshotId（单测 + `V13-S3-NEW-EVENT` + 真挂载层）。
- **展开/收起零请求**：只改本地阅读键；`V13-S1-OLD-SCENE` 的 Host 调用快照 9→9，`V13-S3-AFTER-END` 为 12→12→12（完全一致）；单测断言 toggle 前后调用数不变。
- 关闭窗口/重开：只清本地定时器/订阅，不发 Host 请求；重开模型仍从 Host 读到同一反馈（单测）。浏览/关闭不改变调试状态，也不提供停止/恢复动作。

## 3. 四场景结果（真 Electron 1440×900 + 剧本主机）

截图与逐步骤探针原文：`deliverables/evidence/v13-readonly/shots/`、`shots-report.json`、`scenario-results.json`、`capture.log`。

| 场景 | 剧本/步骤 | 实测结果 |
|---|---|---|
| **Agent 尚未发起** | `V13-S1-IDLE`：打开界面、s1↔s2 切换会话、等 2.6s；`V13-S1-OLD-SCENE`：只有一条旧 close 记录，展开/收起；隔离测试：真 `debugTools` + 假 OpenOCD | 0 调试 chip/hint/记录；两树行仍在线；窗口调用只有 `devices.list/state`、`sessions.*`、`ports.list`、`ssh.*`，`debug.*` **0**；旧记录展开 Host 调用 9→9，零调试按钮；隔离测试中壳路径 `debug.session/control/inspect/experiment` 全部 `host/internal` 拒绝，`sessions=0`、适配器进程 0；授权 Agent（MCP 令牌）仍可 `open→capture`，窗口用同一 feedback 观察。 |
| **全程无人点击** | `V13-S2-NO-CLICKS`：LoRa 双栏；剧本按 Host 已有反馈推进 open(waiting)→resume(core=halted)→capture→experiment(completed)；人只切分栏/看日志 | s1 过程记录 **4** 条（等待/停机/取证/复验），s2 **0** 条不串台；两张会话卡在线（树行有在线圆点）；无等待人工处理的步骤；`debug.*` 0；Host 调用 25 次全部是只读发现/会话投影。 |
| **调试结束后才查看** | `V13-S3-AFTER-END`：先 capture 留下旧现场，随后 close；再展开/收起旧 capture；`V13-S3-NEW-EVENT`：展开旧记录后到达新的 halt 记录 | 结束后 pane 无「调试中」；记录 2 条（capture + close）；展开现场显示同一 `op-after-cap-01` / `snap-after-01` / 会话 `dbg-lora-tx` / 代次 `1` / `restore=resumed` / `captureStatus=complete`，缺数据项如实标未采集/未提供；Host 调用 12→12→12；新事件后旧记录仍展开且 operation/snapshot 不变，新记录默认收起。 |
| **通过对话停止** | `V13-S4-STOPPING`（phase=closing）、`V13-S4-CLEANUP-COMPLETE`（succeeded+resumed）、`V13-S4-RESTORE-UNVERIFIED`（succeeded+core=unknown/restore=unverified） | 停止中：局部提示「停止中」+ 记录标签 `stopping`，不显示「调试中」，无停止按钮；清理完成：提示收起，记录标「清理完成」并写明逐项清理明细未提供；恢复未确认：提示「恢复未确认」，不出现「已停止」，无恢复按钮。窗口关闭/浏览不改调试状态由单测覆盖。 |

## 4. 禁止从明窗发起调试

原始审计：`deliverables/evidence/v13-readonly/path-audit.txt`。

- **窗口侧零 debug 动作**：`client-src` 只有两处字符串比较 `action === 'debug.session.close'`（只读解除判定），没有任何 `debug.*` 调用；窗口模型的 Host 读调用仅为 `DEVICE_READ_ACTION_NAMES.LIST/STATE`。
- **菜单/快捷键/命令/preload/IPC**：`shell/`、`app/` 无 `Menu`/`globalShortcut`/`accelerator`/`registerShortcut`/`before-input-event` 调试入口（命中仅注释/React vendor）；无调试专用 preload/IPC 通道。
- **真实窗口调用**：8 个 Electron 剧本的 Host 调用并集 = `devices.list, devices.state, ports.list, sessions.activate, sessions.list, ssh.guard.get, ssh.profiles.list`；`debug.*` 计数 **0**；无 `serial.write/serial.read/logs.read/serial.raw.read`。
- **Host 边界**：窗口壳路径（root+shell）调用 `debug.session/control/inspect/experiment` 一律 `host/internal`，不触发适配器；`debugTools.stats().sessions=0`、调试器进程 0；授权 Agent 经 `/mcp` 的 `dispatchDebug` 仍可发起，窗口自动显示同一反馈（隔离测试）。
- **无人工控制入口**：无新建调试会话/附加探针/启动/重发/重试/代发；无暂停/继续/单步/停止/断点编辑/读写寄存器/接管/实验取消；无人工 Watch 配置/采集建议/复制复查/提交 Agent/手动比较/确认放行/独立工作台。记录/现场内按钮数为 0（快照或 operation 证据）；只有既有的日志/历史证据入口与只读刷新在 chip 上，二者都只打开已有查看器/重读设备投影。
- 普通串口「暂停」是暂停日志自动滚动，不是 CPU 停机；串口发送、SSH 输入/输入权仲裁、设备管理、烧录按既有规则保留。

## 5. UI / MCP / 归档同 operationId 对照

`test/v13-readonly-crosscheck.mjs`（真 `debugTools` + 假 OpenOCD 子进程；窗口模型只读 `devices.list/state`）输出见 `deliverables/evidence/v13-readonly/operation-crosscheck.json`：

| 字段 | MCP 返回 | 窗口只读反馈 | UI 过程记录 | Host 审计（归档） | 一致 |
|---|---|---|---|---|---|
| operationId | `op-cross-cap` | `op-cross-cap` | `op-cross-cap` | `op-cross-cap` | ✅ |
| snapshotId | `snap-1` | `snap-1` | `snap-1` | `snap-1` | ✅ |
| sessionId | `dbg-1`（open） | `dbg-1` | `dbg-1` | —（审计白名单不含） | ✅（MCP/反馈/UI） |
| generation | `1`（open） | `1` | `1` | — | ✅（MCP/反馈/UI） |
| action / phase | `capture` / `succeeded` | `debug.control.capture` / `succeeded` | 同反馈 | 审计 `debug.control` / `succeeded` | ✅ |
| core / restore | `running` / `resumed` | `running` / `resumed` | `running` / `resumed` | 审计有 core=0 阶段信息 | ✅ |
| close operationId | — | `op-cross-close` | `op-cross-close` | `op-cross-close` | ✅ |

单测同时断言 capture 审计的 `details.snapshotId` 等于 MCP/窗口的 snapshotId，open/capture/close 三个 operationId 在归档里齐全；UI 记录保留 capture 与 close 两条，close 后 `active=false`、停止态 `cleanup-complete`。

## 6. 零硬件请求 / 零调试调用证据

- `V13-S1-OLD-SCENE`：展开前/展开后 Host 调用快照完全一致（9 条：`ssh.guard.get,ports.list,sessions.list,ssh.profiles.list,devices.list,devices.state,sessions.activate,sessions.list,devices.list`）。
- `V13-S3-AFTER-END`：收起→展开→收起三次快照均为 12 条且完全一致；无 `debug.*`。
- 单测：`toggleReadingRecord` 前后 `rpc` 调用数不变；新事件刷新最多一次 `devices.list` + 一次 `devices.state`，零 `debug.*`。
- 8 个剧本 `debug.*` 全为 0；窗口浏览不触发 `serial.read/logs.read/serial.raw.read` 补读。
- 说明：现有 chip 的 details 展开会按 item 128 既有行为重读一次 `devices.state`（只读设备投影，非硬件调试命令）；记录自身的展开/收起不触发任何 Host 调用。

## 7. 测试与编码

所有测试离线隔离：真 `debugTools` + 假 OpenOCD 子进程（本机临时端口/合成数据）、剧本 Host、离线串口/SSH 替身；未接真机/真实口。

| 命令/批次 | 结果 |
|---|---|
| `node --test --test-isolation=none test/v13-readonly-observation.test.mjs` | **10 tests / 10 pass / 0 fail** |
| T1 窗口/模型/五工具回归：`test/v13-readonly-observation.test.mjs test/device-status-ui.test.mjs test/debug-five-rework-r2.test.mjs test/client.test.mjs` | **93 tests / 93 pass / 0 fail** |
| T2 串口/SSH 离线回归：`test/write-data.test.mjs test/serial-service.test.mjs test/ssh-terminal-rpc.test.mjs test/ssh-terminal-input-arbiter.test.mjs test/terminal-input-arbiter.test.mjs test/ssh-terminal-viewport.test.mjs test/ssh-terminal-viewport-unit.test.mjs test/ssh-terminal-input-ui.test.mjs` | **82 tests / 82 pass / 0 fail** |
| T3 架构/守卫/契约：`test/architecture.test.mjs test/architecture-guard-mutations.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs test/mcp-face.test.mjs test/driver-contract.test.mjs` | **122 tests / 122 pass / 0 fail** |
| 变异（`node scripts/v1.3-readonly-observation/mutations.mjs`） | **6/6 全部被定向用例捕获；源码 SHA-256 全部逐字节还原**（原始输出 `mutations.txt`） |
| `test/encoding.test.mjs` | **5 pass / 1 fail**：唯一失败为基线 `4f74a5b` 带入的 `deliverables/design-input/rereview-125/budget.mjs` 与 `deliverables/evidence/debug-five/rework-r3/adapted/budget.mjs`（`git ls-files --eol` 为 `i/none`），与 item 131 报告一致；本单元新增/修改文件均被 `.gitattributes` 钉住且 LF 入库 |
| 全量 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`） | **2024 tests / 2006 pass / 8 fail / 10 skipped / exit=1**（`duration_ms 390556.8`，原始输出 `full-test.txt`）；8 红与 item 131 基线逐条同名：`ensure-electron` 4 项（已装 Electron 45.7.0 vs 固定 44.12.2）、`host-composition` 2 项、`intermittent-tools` 1 项、`encoding` 1 项（上述两个 `budget.mjs` 的 `i/none`）。本单元新增 10 项全部通过，无新增红、无用例删除 |

变异明细：

| 变异 | 注入的生产行为 | 捕获用例 |
|---|---|---|
| M1 | 设备轮询时直接 `debug.control.capture`（窗口发起调试） | 「记录模型：重复采样合并」→ `意外调用 debug.control` |
| M2 | 只读现场里加「停止」按钮（人工控制） | 「只读现场：可用字段如实展示」→ 不得出现人工调试按钮 |
| M3 | 展开/收起记录时 `refresh({force:true})`（历史补读） | 「阅读键只改本地状态」→ 展开记录不得触发 Host 调用（3≠2） |
| M4 | 阅读键改成最新记录键（新事件覆盖阅读） | 「阅读键只改本地状态」→ 实际 `op-read-2` ≠ 期望 `op-read-1` |
| M5 | 寄存器缺口后追加编造的 `0x40000000` | 「只读现场」→ 不得伪造十六进制值 |
| M6 | `stopping` 现场状态写成「清理完成」（停止冒充完成） | 「过程记录」→ 停止中不再成立 |

## 8. 12KB 守卫

`node scripts/debug-five/budget.mjs`：17 个工具、`JSON.stringify(TOOLS)` = **12286 B**，上限 **12288 B**，余 **2 B**；基线 11791 B、delta +495 B（既有五工具基线，本单元未改 `host/mcp-face.js`/工具描述/参数 schema，未新增字节）。原始输出 `budget-12kb.txt`。未删除测试、未放宽守卫、未新增空路由。

## 9. 未验 / 残余 / 边界

- **未接真机/真实 OpenOCD/真实串口/SSH**：Electron 截图与四场景使用 `scripts/u36/capture` 的剧本主机（隔离假数据）；五工具隔离使用假 OpenOCD 子进程（真子进程、本机临时端口、合成数据）。既有真实 S3 证据仅作历史基线，未重跑。
- **窗口读通道的能力边界**：`devices.state.recent.feedback` 不提供源码位置/上下文、已采变量/插桩值、寄存器原值/位域定义、复验 verdict/计数；界面因此按 v1.3 如实标「未采集/未提供/已过期/已淘汰」。若评审要求窗口内直接看到这些快照正文，需要另行设计只读快照投影（会触碰 Host 契约/授权边界），本单元没有新增 Host 路由或 `debug.*` 调用。
- **真实 Agent 进程与真 Electron 窗口联调未做**：隔离测试用真 `debugTools` + MCP 令牌走同一 `dispatchDebug` 反馈形状；真实 MCP 客户端接入窗口运行期的端到端留待后续。
- **烧录分阶段日志**：沿用既有实现，本单元未改；只由 T2/全量既有用例回归，没有新增烧录剧本。
- 记录按 Host 提供的 `observedAt` 排序；Host 未提供代次/运行号时字段留空（不推断）。历史日志查看器/源码查看器没有在本单元重新做端到端（窗口不新增相关入口）。
- 12KB 余量仅 2 B 是既有基线状态；后续任何 MCP 工具面改动都需要先处理预算。

## 10. 提交与工作区

- WIP checkpoint（接手前原样保存）：`3c311ace925c31c6ae59a122b56217dff829e34e`。
- 实现提交：`46cbcc0ceab5015f888b6fdfcc2bd573acce5096`（含代码、`client.js`、测试、剧本、变异/对照脚本、文档、报告与证据）。
- 报告回填提交：见 `git log -1`（仅回填提交 sha 与工作区状态）。
- 提交后 `git status --short`：为空（工作区干净）。未 push、未合 main、未打包/安装。
