# U · Debug 只读观测界面 v1.3 独立评审报告（item 130）

- **评审对象**：分支 `devicebar-electron`；被审 HEAD `14664dcf18aeef5020441272cd37786b22127fc2`（`3c311ac` WIP checkpoint、`46cbcc0` v1.3 只读观测实现、`14664dc` 报告回填）；基线 `9e56f92`。
- **评审范围**：`client-src/model/device-status-model.js`、`client-src/ui/device-status.js`、`client-src/ui/terminal-view.js`、`client-src/ui/panel.js`、`client-src/lib/i18n.js`、`client-src/lib/panel-css.js`、`client.js`、`test/v13-readonly-observation.test.mjs`、`test/v13-readonly-crosscheck.mjs`、`scripts/v1.3-readonly-observation/*`、`scripts/u36/capture/*`、报告与 `deliverables/evidence/v13-readonly/*`。
- **评审方式**：逐文件读实现与测试；`git diff 9e56f92..14664dc` 核对改动面；独立复跑定向/T1/T2/T3/变异/编码/预算/全量；独立校验证据 SHA256；独立重算场景 Host 调用并集与探针；用 Windows Electron 44 独立重跑 2 个剧本并逐字节/逐探针比对；独立执行代码审计与既有隔离边界用例。**只写本报告，未改产品代码。**
- **评审边界**：未接真机、未运行真实 OpenOCD、未打开真实串口/SSH、未 push/合 main/打包。**剧本主机/假 OpenOCD 的通过不等于实机通过。**

---

## 1. 结论

**🔴 阻塞（1 项验收阻塞；实现与证据总体可信）。**

“禁止发起”“当前状态”“过程记录”“停止三态”“零 `debug.*`”以及绝大多数四场景证据都独立复核通过；本次唯一阻断是 **v1.3「只读现场」验收未达成**：窗口只读通道只携带调试元数据，场景正文（源码/变量/寄存器/位域/复验结果）全部显示「未采集/未提供」，而 Host 快照里已经存有变量、寄存器等数据。这不是“客观未采集”，而是只读投影没有把已有证据带给窗口。报告 §9 已如实承认该能力边界，但 §2.3/§3 S3 仍按“符合”收口；独立评审不能替作者把“部分满足”圆成“完成”。

---

## 2. 阻塞问题

### B1　只读现场不携带快照正文/源码/变量/寄存器/位域，v1.3 S3 验收未达成

- **位置**：
  - UI 缺口固定渲染：`client-src/ui/device-status.js:504-523`（`source-context`、`variables`、`registers`、`bitfields` 无条件走 `sceneGapNode`）。
  - 窗口只读投影只有元数据：`host/device-actions.js:398-431`（`recentProjectionOf` 仅复制 operationId/action/phase/core/restore/snapshotId/captureStatus/before/after/stopId/evidenceRef 等）；`host/debug-tool-service.js:4833-4935`（`feedbackFor` 同样不返回寄存器/变量/源码）。
  - Host 快照其实已有内容：`host/debug-tool-service.js:2350-2378`（`variables`、`tasks`、`capture.registers`、`capture.memory`、`capture.stack` 等）；`debug_inspect.read` 可按 `snapshotId` 读取同一份数据。
  - 对照脚本只看标识符：`test/v13-readonly-crosscheck.mjs:97-200` 比较 operationId/snapshotId/sessionId/generation 与 action/phase/core/restore，未调用 `debug_inspect.read`，也未比对任何现场正文。
  - 设计原文：`deliverables/design-input/明窗-Debug只读观测界面-v1.3.md:13`（“点击一条记录就地展开当时的源码位置及少量上下文、已采变量和插桩值、硬件寄存器原值和可验证的位域……”）、`:27`（场景 S3“人可展开旧记录看当时代码、变量和寄存器，现场与同一次 Agent 取证一致”）。
  - 作者报告：`deliverables/U-调试专项-Debug只读观测-v1.3.md:50-55`、`:135` 已写明“窗口只读通道不提供这些内容”；`deliverables/evidence/v13-readonly/shots/V13-S3-AFTER-END-v1.3-readonly-S3-结束后查看-展开旧现场-1440x900.png` 与 `shots-report.json` 的 gap 原文也显示“未提供：快照内容仅保存在 Host，需经 MCP debug_inspect.read 读取；窗口只读通道不返回变量与插桩值”。
- **触发场景**：S3“调试结束后才查看”——Agent 已 capture 出 `snap-after-01`，人展开旧 capture 记录。当前实测：操作号/会话/代次/snapshotId/恢复/完整性可以看见；源码位置及上下文、已采变量与插桩值、寄存器原值全部“未采集/未提供”，位域“Host 未提供定义”。实验记录的复验条件/结果/异常也全部“未提供”。用户看不到 v1.3 要求的现场，只能看到“这里本该有现场”。
- **为什么阻塞**：这是 item 130 的核心交付物，不是可选增强。v1.3 的“未采集、无法匹配、过期和状态未知如实显示”是**兜底规则**，不替代“已采集内容的展示”；本场景中快照明确存在（`snapshotId=snap-after-01`、`snapshotState=available`、`captureStatus=complete`），Host 里也有 `capture.registers`/`variables`。窗口读不到是通道设计缺口，不是数据未采集。报告 §9 已承认，但正文仍把 S3 判为通过，验收口径不一致。`operation-crosscheck.json` 只证明了“标识符一致”，没有证明“现场一致”，不能替代 S3。
- **最小修复建议**（按 v1.3 的“窗口侧只读接口与授权执行入口分离”，只加只读投影，不加任何调试控制）：
  1. 在 **shell 专用只读** 的 `devices.state.recent`（或新增一个 shell-only 只读动作）中，从 Host 已存在的快照存储生成有界 `snapshotExcerpt`：`source`（至少 PC + 最近 ELF 符号；有行表才给行号/上下文）、`variables`/`tasks`、`capture.registers`、必要的 `capture.memory` 小切片、`stopReason`、`captureStatus`/`consistency`；实验记录附 `result`/`status` 的摘要（条件、通过/异常/无效计数、异常样本引用）。全部按 project/device/session/generation/runId/stopId 作用域裁剪并设字节上限；**不新建调试会话、不向目标发命令、不调用 `debug.*`**。
  2. UI 在 `renderDebugRecordScene` 中优先渲染这些字段；只有 `expired`/`evicted`/无快照/未匹配时才保留缺口文案；源码行号/上下文若 Host 确实没有 DWARF/行表，单独标注“未采集”，不要把它和“变量/寄存器未提供”混为一谈。
  3. 把 `test/v13-readonly-crosscheck.mjs` 扩展为同一 `snapshotId` 的 **MCP `debug_inspect.read` 内容 vs 窗口投影 vs UI DOM** 三方对照，并新增一条 S3 断言：展开旧记录必须能看到当次 capture 的寄存器原值/变量值（而不是 gap）；同时保持窗口零 `debug.*` 的断言。
  4. 如果源码行号/上下文需要扩展 capture 契约（DWARF/行表），请协调方明确这是本 item 的一部分还是单独拆分；但**已有**的变量/寄存器数据现在就可以按第 1 条展示，不能继续标“未提供”。

---

## 3. 非阻塞问题 / 风险

### N1　过程记录是最佳努力轮询，快速操作可能漏记，重开窗口只能看到最后一条

- `client-src/model/device-status-model.js:657-670`（2s 轮询）、`:758-764`（投影未变且无进行中调试时不再读 `devices.state`）；Host `feedbackFor` 只返回设备最新会话的最新操作（`host/debug-tool-service.js:4814-4823`）。
- 后果：两个轮询之间完成的操作不会进入窗口记录；窗口在整段 Agent 调试结束后才打开时，最多看到最后一条 feedback（S1-OLD-SCENE 的旧 close 就是这种形态）。S2 用剧本让每次轮询恰好看到一个操作，不能证明真实快节奏 Agent 的“关键动作”完整。建议在只读投影里提供有界的操作/反馈小列表（与 B1 同一通道），或把“最佳努力、可能漏记”写进报告限制。

### N2　停止提示取“最后一条记录”，后续非 close 记录会遮住未决停止

- `client-src/ui/device-status.js:205-208`：`renderInactiveStopHint` 取 `records[records.length - 1]`；如果一条 `stopping`/`cleanup-failed`/`restore-unverified` 的 close 记录之后又来了一个 capture，局部提示会消失（记录上的停止标签还在，但“未确认不显示已停止”的当前状态提示不在了）。建议取“最近一条 stop 非终态的 close 记录”，或把未决 stop 状态单独保存在 view 上。

### N3　close 成功但目标仍 halted 时会显示“清理完成”，恢复值可能来自更早的操作

- `client-src/model/device-status-model.js:376-430`（`paneDebugStopStateOf` 只看 phase/coreState/restore）；Host 的 close `cleanup`/`finalCores` 没有进入 `feedbackFor`（`host/debug-tool-service.js:4833-4935`）。在 `onClose=leave` 或用户手动 halt 后 close 的场景，coreState 可能是 `halted`，`lastRestore` 可能是上一次 capture 的 `resumed`，UI 会显示“清理完成”+“恢复结果 resumed”，语义容易误读。建议在只读投影里带 close 的 `cleanup`/`finalCores`，或把 restore 标成“不适用/未确认”。

### N4　测试对“64 条上限/设备消失清理”覆盖偏弱

- `test/v13-readonly-observation.test.mjs:342-353` 只断言 `PANE_DEBUG_RECORD_LIMIT > 0`，没有构造 65 条验证淘汰；会话/设备消失时的记录清理（`client-src/model/device-status-model.js:805-811`）也没有直接用例。实现代码看起来正确，但建议补 2 条小测试，防止后续回归。

### N5　`scenario-results.json` 没有入库的生成脚本

- 该文件声称“从 shots-report.json 抽取”，但仓库里没有对应生成器（`scripts/v1.3-readonly-observation` 下只有 scenarios/mutations）。原始 `shots-report.json` 已入库且我独立重算关键字段一致，因此只是可追溯性小缺口；建议补一个小脚本或注明手工抽取口径。

### N6　报告文字精度

- §2.3 把“停止原因”列为现场字段，但当前通道实际恒为“未提供：只读反馈不含停止原因”；§3 S2 说 25 次 Host 调用“全部是只读发现/会话投影”，其中包含 `sessions.activate`（普通会话选择，不是调试命令，但不是纯“发现”）。这些不影响功能，但会让读者高估现场完整度。
- §2.1 说调试 chip“不额外占行”；在 1440 宽的 S2 截图中 chip 实际换到第二行。规范只要求“平时不占额外高度”，实现本身可接受，措辞建议改成“无调试时不占；调试中有标题行细节（可能换行）”。

### N7　窗口级“关闭不改调试状态”只测了模型 dispose

- `test/v13-readonly-observation.test.mjs:309-340` 验证的是 `PaneDebugStatusModel.dispose()` 零请求和重开读到同一反馈；真实窗口关闭走 `shell/main.mjs` 的 `createCloseRouter`，用户可选择连 Host 一起关（`host.shutdown`）。v1.3 的“关掉详情不停止调试”在记录层面成立，但“窗口关闭”在应用层的语义没有被本单元端到端验证；建议区分“关详情/关面板”和“关窗口/关 Host”，必要时补一条窗口级测试或明确报告口径。

---

## 4. 已执行核对

### 4.1 代码与边界

- `git diff --stat 9e56f92..14664dc -- host app mcp shell` **为空**：Host 五工具/授权/快照契约、壳主进程无改动；`client.js` 已由 `node scripts/build-client.mjs` 重建，T3 `client-src-drift` 通过。
- `client-src` 全量搜索 `debug.*`：代码中只有 `client-src/model/device-status-model.js:279`、`:380` 两处 `debug.session.close` **字符串比较**，无任何调用（其余命中为注释）；`client-src` 的 RPC 只有 `DEVICE_READ_ACTION_NAMES.LIST/STATE`（`device-status-model.js:723,767,992,1022`）。
- `shell/`、`app/` 非 vendor 代码：无 `Menu`/`globalShortcut`/`accelerator`/`registerShortcut`/`before-input-event` 调试入口；`app/services.mjs:209-210` 仅有旧 D1/D4 删除说明。preload/IPC 是通用 `skylight:*` 通道，无调试专用通道。
- `host/driver-catalog.js:24-27`：`devices.list/state` 为 `entries:['shell']` 的只读入口；`host/actions.js:2254-2267` 的 `dispatchShell`/`dispatchDebug` 分离。隔离测试 `test/v13-readonly-observation.test.mjs:620-633` 断言窗口壳路径调用 `debug.session/control/inspect/experiment` 全部 `host/internal`、`sessions=0`、适配器进程 0；我复跑该测试通过。
- 人工流程清理：`client-src` 无 debug 暂停/继续/单步/停止/断点/寄存器/接管/实验取消/重试入口；无 Watch 配置/采集建议/复制复查/提交 Agent/手动比较/确认放行/独立工作台；`client-src/ui/tree.js` 右键菜单只有 rename；terminal 的 `retry/pause` 是串口流/自动滚动，既有功能。
- 12KB：`node scripts/debug-five/budget.mjs` = `tools=17 bytes=12286 limit=12288 margin=2 baseline=11791 delta=+495`；`host/mcp-face.js`、`scripts/debug-five/*` 无 diff。

### 4.2 测试复跑（WSL，Node v24.15.0；`GIT_DIR`/`GIT_WORK_TREE` 指向 worktree 元数据）

| 命令 | 结果 |
|---|---|
| `node --test --test-isolation=none test/v13-readonly-observation.test.mjs` | **10/10 pass** |
| T1：上述 + `device-status-ui` + `debug-five-rework-r2` + `client` | **93/93 pass** |
| T2：`write-data`、`serial-service`、`ssh-terminal-*` 等 8 文件 | **82/82 pass** |
| T3：`architecture`、`architecture-guard-mutations`、`client-src-isolation`、`client-src-drift`、`mcp-face`、`driver-contract` | **122/122 pass** |
| `node scripts/v1.3-readonly-observation/mutations.mjs` | **6/6 caught，restore=all byte-identical** |
| `node --test --test-isolation=none test/encoding.test.mjs` | **5 pass / 1 fail**，唯一失败为既有 `deliverables/design-input/rereview-125/budget.mjs`、`deliverables/evidence/debug-five/rework-r3/adapted/budget.mjs` 的 `i/none`（`4f74a5b` 带入，item 131 报告同名） |
| `npm test` | **2024 tests / 2006 pass / 8 fail / 10 skipped / exit=1**，8 红与 item 131 基线逐条同名：`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1、`encoding` 1；新增 10 项全过 |
| `sha256sum -c deliverables/evidence/v13-readonly/SHA256SUMS` | **19/19 OK** |

上述失败涉及的 `test/ensure-electron.test.mjs`、`test/host-composition.test.mjs`、`test/intermittent-tools.test.mjs`、`test/encoding.test.mjs` 在本 diff 中均无改动，确认非本单元引入。

### 4.3 四场景与真实 Electron 复跑

- 逐条重算 `shots-report.json`：8 个剧本 `hostCalls` 并集 = `devices.list, devices.state, ports.list, sessions.activate, sessions.list, ssh.guard.get, ssh.profiles.list`；`debug.*`=0、`serial.read/write`、`logs.read`、`serial.raw.read`=0；S1 两树行在线、S2 s1=4/s2=0、S3-AFTER-END 12→12→12、S3-NEW-EVENT 旧记录保持 open 且新记录 closed、S4 三种 stop 状态/hint 均与报告一致。
- **独立 Windows Electron 44 重跑**（`electron.exe --only V13-S1-OLD-SCENE,V13-S4-STOPPING`，脚本主机同 `scripts/u36/capture`）：2/2 成功；`V13-S1-OLD-SCENE` 截图与入库证据 **SHA-256 完全相同**（`034403826a42...`），`V13-S4-STOPPING` 探针字段（rec=1、open=1、hint=stopping、logHeight=102、calls 9 条）与证据一致；该截图字节不同（未逐像素分析原因），关键 DOM/调用探针一致。
- 8 张 PNG 均为 1440×900；S1-OLD-SCENE 的“旧现场”展开截图显示 fields/gaps、无任何停止/继续/单步/寄存器按钮；S4-STOPPING 显示“停止中”、无“已停止”；S4-RESTORE-UNVERIFIED 显示“恢复未确认”、无“已停止”；S4-CLEANUP-COMPLETE 无局部提示、记录标“清理完成”。

### 4.4 证据真实性

- `SHA256SUMS` 全部通过；`budget-12kb.txt` 与当前预算脚本输出一致；`operation-crosscheck.json` 的 operationId/snapshotId/sessionId/generation/action/phase/core/restore 与我复跑 `node test/v13-readonly-crosscheck.mjs` 一致；`targeted-tests.txt`、`mutations.txt`、`full-test.txt` 的计数与复跑一致；`capture.log` 为 8/8 成功。
- 结论：证据不是伪造的；问题在于**证据覆盖的是元数据一致性，而不是 v1.3 要求的现场正文**。

---

## 5. 未核对 / 无法核对

- **未接真机、未跑真实 OpenOCD、未打开真实串口/SSH**：所有五工具证据使用 `test/fixtures/debug-fake-openocd.mjs` 假 OpenOCD 子进程（真子进程、本机临时端口、合成数据）；四场景使用 `scripts/u36/capture/scripted-host.mjs` 剧本主机。真实 Agent + 真实 MCP 客户端 + 真 Electron 运行期的端到端未做。
- **源码行号/上下文**：当前 Host 快照没有 DWARF/行表，无法在窗口验证“当时的源码位置及少量上下文”；本报告只确认现有变量/寄存器数据也未展示。修复若需要行表，应先补 capture 契约/ELF 行表，或由协调方明确拆分。
- **基线全量重跑**：我只在 HEAD 上跑全量，并把 8 个失败名与 item 131 报告逐条对照；未在 `9e56f92` 上再跑一遍全量（涉及环境/时间成本），但失败文件均不在本 diff 内。
- **应用级窗口关闭/Host 关闭**：未端到端验证 `createCloseRouter` 的“关窗口时是否/如何关 Host”对调试状态的影响；单测只覆盖模型 `dispose`。
- `templates/roles/06-代码评审员.md` 在本工作区不存在，评审按任务描述的角色与既有评审报告口径执行。
- 未做真实性能/长时间运行实验；除 12KB 守卫外没有新增性能实验。

---

## 6. 提交说明

- 本次只新增本评审报告，未修改任何产品代码、测试、证据或配置；未 push、未合 main、未打包。
- 被审 HEAD：`14664dcf18aeef5020441272cd37786b22127fc2`。评审报告提交见 `git log -1`（本报告单独一次 docs 提交）。
