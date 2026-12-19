# U · 移除设备摘要栏 报告（Electron 线）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\devicebar-electron`（WSL：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/devicebar-electron`）
- 分支：`devicebar-electron`；基线：`yanen-bohoon/debug-product` 的 `4f74a5b6f287343436d63961f22e7c59018ce5f4`（已 `git rev-parse HEAD` 核对）
- 范围：Electron 前端。未改 Host、未改冻结契约、未改 Debug R3 工作区、未合 main、未 push、未安装、未打包。
- 对齐：已按 2026-12-19 的 Debug 界面 v1.2 修正执行——明窗只读观测，不新增/不触发任何调试发起、附加、重试或代发入口；只调用 `devices.list` / `devices.state` 两个只读设备投影。

## 1. 改动摘要

| 文件 | 改动 |
|---|---|
| `client-src/ui/panel.js` | 删除 `sh-device-status-slot` 常驻摘要挂载与 `shellDeviceStatusOf`；新增 `shellPaneDebugOf`（按会话调试提示模型，模块级单例）；订阅快照并按会话集合变化/窗口聚焦/展开按需刷新；把 `paneDebugView` 传入 `renderTerminal`，按 `session.id` 绑定。导出 `renderTerminal` 供分栏绑定用例直接测试。 |
| `client-src/model/device-status-model.js` | 新增 `deviceForSessionOf`（会话端点 → 设备，歧义不猜）、`paneDebugActiveOf`（只认真实调试反馈；`debug.session.close` 即解除）、`paneDebugHintOf`（等待/命中断点/恢复失败/未知四类）、`PaneDebugStatusModel`、`createPaneDebugStatusModel`、`EMPTY_PANE_DEBUG_STATUS`、`PANE_DEBUG_POLL_MS`。旧 `DeviceStatusModel` 保留但不再由面板挂载。 |
| `client-src/ui/device-status.js` | 删除顶部整块摘要渲染器，改为 `renderPaneDebugStatus(h, view, handlers) -> { chip, hint }`：标题行的「调试中」原生 details 块 + 四类局部单条提示。保留 A7 字段与 `feedbackFullTextOf`。 |
| `client-src/ui/terminal-view.js` | `renderTerminalPane` 新增 `debug` / `onOpenDebugEvidence` / `onRefreshDebug`；`paneDebug.chip` 放进 `.dsl-pane-actions`（现有 pane 标题行），`paneDebug.hint` 放进既有 presence 节点序列，与断线/缺口/丢行/冻结并存。 |
| `client-src/lib/panel-css.js` | 新增 `.dsl-debug-chip*`（含展开时 `:has(> [open])` 临时撑高标题行）与 `.dsl-presence-debug-*` 样式。旧摘要本身是行内样式，随渲染器删除，无独立样式表块可删。 |
| `client-src/lib/i18n.js` | 删除旧摘要专用键（`deviceStatus*`/`deviceBinding*`/`deviceState*`/`deviceOperator*`/`deviceVerification*`/`deviceExternal`/`deviceFixtureTag` 等，zh/en 各删约 40 键）；新增 9 个调试提示键（`debugActive` + 4×title/body）。zh/en 键集保持一致。 |
| `client.js` | 用 `node scripts/build-client.mjs` 重建（见 §6）。 |
| `docs/MCP-TOOLS.md` | S11 行说明 `[data-sh-device-summary]` 改挂所属会话 pane 标题行、绑定 `data-dsh-debug-session`、普通运行不渲染；A7 字段不变。 |
| `test/device-status-ui.test.mjs` | 重写：保留设备模型映射/旧模型行为测试；新增按会话匹配、四类提示、A7 渲染/展开、stale/expired 分离、证据/刷新回调、空闲/调试中轮询计数、轴时间戳不触发重复 state 读、列表失败保留只读重试、替代后端 source 标注、双栏绑定不按焦点、并存、顶部常驻摘要已移除、面板 `renderTerminal` 分栏绑定。 |
| `test/debug-five-rework-r2.test.mjs` | S11 用例改调 `renderPaneDebugStatus`，断言同一组 A7 字段、details 展开、`stale`/`expired` 分离；未放宽原断言。 |
| `scripts/device-summary-removal/scenarios.mjs` | 新增真实 Electron 前后对比剧本（单会话/无设备/split-v/split-h/A7 折叠与展开/断线等待+缺口/冻结并存）。 |
| `scripts/u36/capture/main.mjs`、`scripted-host.mjs` | 证据工具扩展：`--root`（加载基线副本页面）、`--scenarios`（外部剧本）、`pingStream` 与 400ms 无副作用 `ping` 心跳（避免长步骤把空闲误演成「数据流已中断」）。不改产品行为。 |
| `.gitattributes` | 给无扩展名的证据清单 `deliverables/evidence/device-summary-removal/SHA256SUMS` 钉 `text eol=lf`（编码守卫要求所有入库文本被钉住）。 |

Host 侧 0 改动；`host/`、`app/`、`mcp/`、`shell/` 无 diff。

## 2. 前后截图与高度差（真实 Electron，1440×900，隔离剧本主机）

截图均为同一剧本、同一窗口尺寸，由真实 `shell/window.html` + `client.js` 在 Electron 44 里渲染；基线截图用 `--root` 加载 `4f74a5b` 的干净副本（`client.js`/`shell/`），改动后截图加载当前 `client.js`。未启动/停止生产 Host，未触碰用户窗口，未杀任何 Electron 进程。

绝对路径前缀：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\devicebar-electron\deliverables\evidence\device-summary-removal\`

| 场景 | 基线截图 | 改动后截图 | 顶部常驻槽高度（前→后） | 日志高度（前→后，px） | 说明 |
|---|---|---|---|---|---|
| DS-SINGLE 单会话 | `before\DS-SINGLE-device-summary-单会话-1440x900.png` | `after\DS-SINGLE-device-summary-单会话-1440x900.png` | 202 → 0 | s1：546 → 748（**+202**） | 顶部摘要整块消失；tab 栏、在线圆点、左卡不变 |
| DS-NODEV 无设备 | `before\DS-NODEV-device-summary-无设备-1440x900.png` | `after\DS-NODEV-device-summary-无设备-1440x900.png` | 95 → 0 | s1：653 → 748（**+95**） | 不再出现「未发现设备」常驻行；无调试时不加任何行 |
| DS-SPLIT-V `split-v`（左右） | `before\DS-SPLIT-V-device-summary-双栏左右-1440x900.png` | `after\DS-SPLIT-V-device-summary-双栏左右-1440x900.png` | 250 → 0 | s1：486 → 651（**+165**）；s2：486 → 736（**+250**） | 仅发送端 s1 有「CPU0 暂停」提示 + 「调试中」块；接收端 s2 无任何调试提示；两栏均回收（s1 少 85px 是断点提示行 + 标题行换行所致） |
| DS-SPLIT-H `split-h`（上下） | `before\DS-SPLIT-H-device-summary-双栏上下-1440x900.png` | `after\DS-SPLIT-H-device-summary-双栏上下-1440x900.png` | 250 → 0 | s1：207 → 265（**+58**）；s2：207 → 332（**+125**） | 同上；上下分栏每栏本身更矮，s1 断点提示/换行占用更多相对空间，s2 完整回收 125px |
| DS-A7 A7 同源（折叠） | `before\DS-A7-device-summary-A7同源-1440x900.png` | `after\DS-A7-device-summary-A7同源-1440x900.png` | 250 → 0 | s1：498 → 748（**+250**） | A7 字段在所属 pane 标题行；成功 capture 只保留「调试中」，不额外占行 |
| DS-A7-OPEN 展开 | `before\DS-A7-OPEN-device-summary-A7展开-1440x900.png` | `after\DS-A7-OPEN-device-summary-A7展开-1440x900.png` | 560 → 0 | s1：188 → 394（**+206**） | 原生 details 展开完整结果（展开高度从顶部整块移到所属 pane 标题行） |
| DS-COEXIST 提示并存 | `before\DS-COEXIST-device-summary-提示并存-1440x900.png` | `after\DS-COEXIST-device-summary-提示并存-1440x900.png` | 250 → 0 | s1：333 → 516（**+183**） | 改动后 s1 同时有：断线等待（waiting-device）+ 流缺口（gap=1）+ 丢行（lost=1）+ 断点提示 + 调试块 |
| DS-COEXIST-FROZEN 冻结并存 | `before\DS-COEXIST-FROZEN-device-summary-冻结并存-1440x900.png` | `after\DS-COEXIST-FROZEN-device-summary-冻结并存-1440x900.png` | 250 → 0 | s1：370 → 553（**+183**） | 改动后 s1 同时有：冻结（frozen=1）+ 流缺口（gap=1）+ 丢行（lost=1）+ 断点提示 + 调试块 |

DOM 探针原始数据：`dom-before.json` / `dom-after.json`（含每个场景的 `data-sh-device-summary` 数量、顶部槽高度、每个 pane 的标题行/提示/日志高度、HTML 片段）；原始报告在 `before\report.json` / `after\report.json`。

## 3. 左卡 / 右栏分工核对

| 区域 | 期望 | 实测（改动后） |
|---|---|---|
| 左侧会话卡/树 | 只保留会话名称 + 会话连接状态 + 原有设备悬浮详情；无调试/烧录/CPU/证据/按钮；不改写会话在线状态 | 未改 `cards.js`/`tree.js`。DS-SPLIT-V/H 的 `treeRows` 两行均为 `sh-tree-dot` 在线圆点，文案仅名称/端点/`human`；无新增节点或按钮。 |
| 顶部区域 | 无任何状态都占行的设备摘要；不换位置保留整块、不做替身 | DS-SINGLE / DS-NODEV / 所有分栏：`.sh-device-status-slot` 不存在（`topSlotPresent:false`，`topSlotHeight:0`），`data-sh-device-summary` 仅在调试反馈所属 pane 内出现。 |
| 右栏 pane 顶部 | 按 `session.id` 显式绑定；调试中仅标题行短标；四类状态才加局部单条提示；不按当前焦点猜 | DS-SPLIT-V/H：s1（发送端）`chipSession:"s1"`、`hintKind:"breakpoint"`；s2（接收端）chip 0、hint null。`dom-after.json` 显示 s1 提示文本为「CPU0 暂停（命中断点/观察点）」+「操作：op-lora-tx-01」。 |
| 调试块 | 普通运行不加行；成功 capture 保留「调试中」，native details 可展开 A7 字段；正常解除收起 | DS-A7 折叠：chip 1、hint null；`chipDetailsOpen:false`。DS-A7-OPEN：`chipDetailsOpen:true`，展开含 operationId/action/phase/core/restore/source/snapshotId/observedAt/stale/expired/evidenceRef。`debug.session.close` 与非 debug 反馈在单测中返回 `{chip:null,hint:null}`。 |
| 只读/不发起调试（v1.2） | 窗口不发起/附加/重试/代发调试，不向目标发调试命令；Agent 未发起时零调试副作用 | 改动后所有剧本的 Host 调用仅：`devices.list`、`devices.state`、`ports.list`、`sessions.list`、`sessions.activate`、`sessions.close`、`ssh.guard.get`、`ssh.profiles.list`；**无任何 `debug.*` 调用**（`dom-after.json` 的 `calls` 汇总）。「刷新设备投影」只重读 `devices.state`；打开/收起 details 仅在展开时调用同一恢复读，不触发调试动作。 |
| 证据/刷新按钮 | 只复用既有日志/历史入口与只读刷新 | 仅保留原有 `[data-sh-device-evidence-open]`（log/raw → 现有日志查看器/历史浏览器）和 `[data-sh-device-refresh]`（只读设备投影重读）；未新增调试控制/暂停/继续/单步/断点/接管/实验/重试入口。 |

## 4. A7 选择器映射与同源字段

**映射（旧选择器不变名，只搬位置）：**

| 旧位置 | 新位置 |
|---|---|
| 顶部 `.sh-device-status-slot > [data-sh-device-summary="true"]`（壳面板会话区域上方，始终渲染） | `<details class="dsl-debug-chip" data-sh-device-summary="true" data-sh-device-feedback-details="true" data-sh-device-session-id="s1" data-dsh-debug-session="s1" data-dsh-debug-kind="debugging">`，位于所属会话 pane 的 `.dsl-pane-actions`（现有标题/动作行）内；仅当该会话匹配到活跃调试反馈时渲染，普通运行不渲染 |

- 新元素同时带 `data-dsh-debug-session` 与 `data-sh-device-session-id`，逐 pane 绑定到 `session.id`；多栏时 `document.querySelector('[data-sh-device-summary]')` 找到的是 DOM 顺序第一个有调试的 pane（同旧脚本单例语义）。
- 旧 R2 窗口脚本（`scripts/debug-five/run-r2-window.mjs`）的前提是「没有串口会话时顶部摘要也显示」；按本任务，这条常驻展示已被有意移除，A7 信息必须落在所属会话处，因此该脚本未重跑（其 fixture 无串口会话）；同源字段由本单元 DS-A7/DS-A7-OPEN 真实 Electron 剧本覆盖，`docs/MCP-TOOLS.md` 已更新说明。`specs/debug-five-tools-contract.md` 冻结契约未改（选择器名保持不变）。

**同源字段（DS-A7 实测 DOM）：**

| 字段 | 选择器/属性 | 实测值 |
|---|---|---|
| operationId | `[data-sh-device-operation-id]`（标题行 + 完整结果） | `op-a7-window-01` |
| observedAt | `[data-sh-device-feedback-observed-at]` | `1759999999880`（显示 `2025-10-09 16:53:19`） |
| snapshotId | `[data-sh-device-snapshot-id]` | `snap-a7-01` |
| evidenceRef | `[data-sh-device-evidence="snapshot"]`，文本 `证据：snapshot · snapshotId=snap-a7-01`；完整结果 `evidenceRef={...}` | `kind=snapshot, snapshotId=snap-a7-01, sessionId=dbg-a7, operationId=op-a7-window-01` |
| core | `[data-sh-device-core]`，文本 `core=running` | `running` |
| restore | `[data-sh-device-restore]`，文本 `restore=resumed` | `resumed` |
| source | `[data-sh-device-source]`，文本 `source=real` | `real` |
| stale / expired | `[data-sh-device-feedback-stale="true"]` 与 `[data-sh-device-feedback-expired="true"][data-sh-device-feedback-expired-reason]` 两个独立节点；完整结果 `stale=false` / `expired=false` 分行 | DS-A7 为 false/false；单测与 R2 S11 覆盖 true/true 及「view.stale 不冒充 expired」 |
| 完整结果 | `[data-sh-device-feedback-details="true"]`（details 本体）+ `[data-sh-device-feedback-full="true"]` | 展开后含 `operationId=`、`action=`、`phase=`、`core=`、`coreState=`、`restore=`、`source=`、`snapshotId=`、`snapshotState=`、`expired=`、`observedAt=`、`stale=`、`captureStatus=`、`before=`、`after=`、`stopId=`、`evidenceRef=` |
| 无引用 | `[data-sh-device-evidence="missing"]` + 文案 | 「无法定位到原始片段（证据引用未提供）」；不渲染证据跳转按钮 |
| 刷新/证据跳转 | `[data-sh-device-refresh]`、`[data-sh-device-evidence-open="log|raw"]` | 保留原行为；只读刷新/打开现有查看器 |

`dom-after.json` 的 `DS-A7` 记录原文：`summaryCount:1`、`panels[s1].chipSession:"s1"`、`chipText` 含 `调试中 / op-a7-window-01 / core=running / restore=resumed / source=real / 快照 snap-a7-01 / 观测时间 2025-10-09 16:53:19 / 证据：snapshot · snapshotId=snap-a7-01`；`DS-A7-OPEN` 的 `chipDetailsOpen:true` 且 `chipText` 含 `operationId=op-a7-window-01 ... stale=false ... evidenceRef={"kind":"snapshot","snapshotId":"snap-a7-01",...}`。

## 5. 轮询审计

**改动前**：顶部摘要挂载即 `DeviceStatusModel.start()` → 立即 `devices.list` + `devices.state`，之后无论有无会话、窗口是否可见，都每 2s `devices.list`；`devices.state` 只在焦点设备变化或显式刷新时读。空窗口也持续轮询。

**改动后**：`PaneDebugStatusModel`（挂载在 `shellPaneDebugOf`，由面板 `useSync` 订阅）：

- **空窗口（无串口会话）**：`start()` 不发请求、不挂定时器（对比旧实现空窗口 10s 7 次请求）。
- **有串口会话且空闲**：初始一次 `devices.list` + 匹配设备各一次 `devices.state`；之后每 2s 只 `devices.list`（设备投影签名未变且无进行中调试时复用上一条 `devices.state`，不重复读）。
- **调试进行中（该 pane 有活跃调试反馈）**：每拍 `devices.list` + `devices.state`（跟随阶段/进度/stale/expired）。
- **执行手动刷新 / 展开完整证据（details onToggle）**：`refresh({ force: true })` 立即重读状态（仅读设备投影，不发调试动作）。
- **窗口隐藏（`document.visibilityState === 'hidden'`）**：定时器回调直接返回，不发请求。
- **停止**：面板卸载 `stop()` 清定时器；会话集合为空时 `refresh()` 也会停表。
- **消费者结论**：不是「无消费者」。按 v1.2「Agent 发起后窗口自动展示」，该只读发现轮询是展示 Agent 已发起调试的消费者，因此保留，但收敛为「有串口会话 + 文档可见」且不读完整日志/raw/归档；未调用任何调试动作或新建调试会话。

**计数证据**（`polling-audit.txt`，模拟 10 秒 = 初始一次 + 5 个 2s 拍，只数 `devices.list`/`devices.state`）：

| 场景 | 请求数（10s） | 明细 |
|---|---|---|
| 旧模型 · 空窗口 | 7 | `list, state` + 5×`list`（timer 2000ms） |
| 旧模型 · 1 串口会话空闲 | 7 | 同上 |
| 新模型 · 空窗口 | **0** | 无请求、无 timer |
| 新模型 · 1 串口会话空闲 | 7 | `list, state` + 5×`list`（state 只在初始/变化时读） |
| 新模型 · 1 串口会话调试进行中 | 12 | 6×(`list` + `state`)；多出的 5 次 `state` 是调试活跃期实时读 |
| 新模型 · 调试中但窗口隐藏 | 2 | 仅初始 `list+state`，5 拍全部跳过 |

`test/device-status-ui.test.mjs` 中「pane debug: 空闲保留只读发现轮询，但只读目录；状态只在变化/调试中读取」对同一序列做了断言并通过（另外断言不出现 `logs|raw|snapshot|serial.read`）。

## 6. 构建、测试与变异

**构建**：`node scripts/build-client.mjs` → `client.js rebuilt: lib/i18n, lib/panel-css, ui/terminal-view, ui/device-status, ui/panel, model/device-status-model`；提交的 `client.js` 与工作区重建一致。

**定向测试**（原始输出 `targeted-tests.txt`）：

| 命令 | 结果 |
|---|---|
| `node --test test/device-status-ui.test.mjs` | 19/19 通过 |
| `node --test --test-isolation=none test/client.test.mjs test/disconnect-freeze.test.mjs test/stream-gap-client.test.mjs test/device-wait.test.mjs` | 92/92 通过（含面板/split/断线等待/流缺口/冻结/提示并存的既有用例） |
| `node --test --test-isolation=none test/debug-five-rework-r2.test.mjs` | 14/14 通过（S11 A7 同源字段与 details 展开断言保持） |
| `node --test --test-isolation=none test/client-src-isolation.test.mjs test/client-src-drift.test.mjs test/architecture.test.mjs` | 46/46 通过（生成区漂移、独立导入、分层守卫） |
| `node --test --test-isolation=none test/error-copy.test.mjs test/log-viewer-ui.test.mjs test/close-timeout-copy.test.mjs` | 28/28 通过（i18n 文案/语言键） |

i18n 键集一致性由 `test/client.test.mjs` 的 en/zh 键排序断言看守（已通过）；未发现独立的「已删键不得回流」断言文件，本次删除的旧摘要键在两语言词典中对称移除且无源码/测试引用残留（`grep` 核对）。

**encoding 测试**（`encoding.txt`）：5/6 通过；唯一失败为既有基线文件 `deliverables/design-input/rereview-125/budget.mjs` 与 `deliverables/evidence/debug-five/rework-r3/adapted/budget.mjs`（`git log` 显示它们来自基线 `4f74a5b`，本次未改动）在索引里是 `i/none`。运行环境说明：本工作区 `.git` 由 Orca 写成 `C:/...` 路径，Linux git 无法解析；测试时临时把 `.git` 的 gitdir 指向 `/mnt/c/...` 的同一 worktree 元数据，跑完立即还原为原值（证据文件头已注明）。本次新增/修改的源文件全部不在 offender 列表。

**全量 `npm test`**：见下方「全量结果」小节（运行前已确认 Debug R3 的全量已结束且无其他全量在跑）。

**变异红证**（`mutations.txt`）：

- **M1（常驻摘要加回来）**：在 `panel.js` 工作区前插回 `sh-device-status-slot` + `data-sh-device-summary` 节点，重建 `client.js` 后跑 `test/device-status-ui.test.mjs` → 18 通过 / 1 失败：`阶段 4 常驻摘要已移除：壳面板顶部不再有设备摘要节点`。恢复后 19/19 通过。
- **M2（pane 绑定退回 activeSessionId）**：把 `renderTerminal` 的 `paneDebug.bySession?.[session.id]` 改为 `paneDebug.bySession?.[snapshot.activeSessionId]`，重建后跑同一测试 → 18 通过 / 1 失败：`面板分栏绑定：每个 pane 只取自己 session.id 的调试视图，不按 activeSessionId 复制`。恢复后 19/19 通过、`client.js` md5 与改动前一致（`8916ae593e646377564f63e2fc01b2d6`）。

## 7. 未验 / 不支持 / 边界

- 真实硬件、真实 OpenOCD、真实串口/COM 未使用：窗口证据全部为真 Electron + `scripts/u36/capture` 剧本主机（隔离假数据），非真机 A7 最终验收。
- 真实 Agent/MCP 在窗口运行期发起调试的端到端未联调：剧本主机按 `devices.state.recent.feedback` 真实形状返回；`dom-after.json` 证明窗口未调用任何 `debug.*`。真实 Host 的 `debugTools` 路径在 MCP open/capture/halt/resume/close 下产生同一 feedback 形状（R2/R3 既有离线证据 + 本单元单测覆盖）。
- 旧 `scripts/debug-five/run-r2-window.mjs`（A7 窗口脚本）未重跑：它依赖「无会话也显示顶部摘要」的旧前提；本任务有意移除该常驻展示并把 `[data-sh-device-summary]` 迁到所属会话 pane。选择器名未变，DS-A7/DS-A7-OPEN 用真实 Electron 验证同一组同源字段与原生 details 展开。
- 替代后端 `debug-openocd-service`（`SKYLIGHT_DEBUG_OPENOCD`，与 `debugTools` 互斥）的 `feedbackFor` 不返回 `action:debug.session.close`；在 close 后若其反馈仍留在内存，pane 的「调试中」块可能保留到最后一条反馈消失/宿主重启，直到其投影变化；五工具 `debugTools` 路径在 close 后由 `paneDebugActiveOf` 立即收起（单测覆盖）。这是既有 Host 反馈形状限制，本次未改 Host。
- 调试提示的设备匹配只认 `devices.list` 端点上的 `locator`/`bindingEvidence[].value` 与会话 `path`/`stableId` 字面相等；同一端点匹配到多个不同设备且无唯一 `confirmed` 时返回不显示（不猜）。会话日志行只承载串口 RX/TX，没有调试/A7 事实，因此未用 `lastDeviceFeedbackOf(session.lines)` 合成调试状态或字段；A7 反馈唯一来源是 Host `devices.state.recent.feedback`。
- 轮询在调试活跃期从旧模型约 7 次/10s 增至 12 次/10s（实时阶段/stale/expired 所需）；窗口隐藏与空窗口已降为 0（隐藏时仅初始读取）。`--instance` 在本仓库 Host/壳参数中不存在，隔离实测用独立 `--user-data-dir` + 剧本主机（不启动生产 Host）。
- 冻结/断线/缺口提示路径未改；本次只验证了与调试提示并存不覆盖（单测 + DS-COEXIST / DS-COEXIST-FROZEN 真实窗口）。

## 8. 交付与提交

- 证据目录：`deliverables/evidence/device-summary-removal/`（`before/`、`after/` 截图与报告、`dom-before.json`、`dom-after.json`、`targeted-tests.txt`、`encoding.txt`、`polling-audit.txt`、`mutations.txt`、`full-test.txt`、`SHA256SUMS`）。
## 9. 全量结果、提交与工作区

- **全量 `npm test`**（`node --test --test-isolation=none "test/*.test.mjs"`，最终代码，2026-12-19；启动前已确认 Debug R3 的全量已结束且无第二个全量在跑；原始输出 `full-test.txt` 末尾 `exit=1`）：
  - `tests 2014 / pass 1996 / fail 8 / skipped 10 / cancelled 0 / duration_ms 497743`。
  - 8 个失败全部是**既有基线/基线带入、与本次改动无关**：
    - `ensure-electron` 4 项（已装 Electron 45.7.0 vs 固定 44.12.2 的安装/版本测试）；
    - `host-composition` 2 项（组合根动作依赖 / profiles·guard·log settings 真实文件）；
    - `intermittent-tools` 1 项（`serial_session open forwards presence options...`）；
    - 以上 7 项与 R2 冻结基线记录 `deliverables/evidence/debug-five/rework-r2/full-test-summary.txt` 的 7 红完全同名。
    - `encoding` 的「被跟踪的文本文件在仓库里存的就是 LF」1 项：由基线提交 `4f74a5b` 已带的 `deliverables/design-input/rereview-125/budget.mjs` 与 `deliverables/evidence/debug-five/rework-r3/adapted/budget.mjs`（`git ls-files --eol` 为 `i/none`）触发；`git log` 显示两文件来自 `4f74a5b`，本次未改。
  - 本次涉及/新增的测试（`test/device-status-ui.test.mjs` 19 项、`test/debug-five-rework-r2.test.mjs` 14 项、`test/client.test.mjs` 50 项、`client-src-isolation`/`drift`/`architecture` 等）在全量里全部通过；全量期间只读 `devices.list`/`devices.state` 的窗口用例与其余测试无额外失败。
  - 运行环境：WSL Linux Node v24.15.0；为绕过 Orca 写入的 `C:/...` `.git` 路径，用 `GIT_DIR`/`GIT_WORK_TREE` 指向同一 worktree 元数据（不改 `.git` 文件）。

- **实现提交**：`5e81365218432ceb90fd54580729f5fe4c7959cd`（分支 `devicebar-electron`，中文提交信息 `fix(panel): 移除顶部常驻设备摘要，调试提示归所属终端 pane`；含代码、`client.js`、测试、文档、证据与本报告）。
- **报告回填提交**：见 `git log -1`（仅把上面的提交 sha 与工作区状态回填进本文件）。
- **提交后 `git status --short`**：实现提交后为空；工作区干净（`.u36-probe/` 为本地忽略目录，未入库）。未 push、未合 main、未打包/安装。
