# U · Debug 只读观测界面 v1.3 报告（Electron 线，item 130）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\devicebar-electron`（WSL：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/devicebar-electron`）
- 分支 / 基线：`devicebar-electron`；接手基线 `9e56f9292ec116fbcf8780796ad3d7c3ef31d7c1`，先以 `3c311ace925c31c6ae59a122b56217dff829e34e` 保存上一 worker 的 WIP checkpoint，再在其上完成。
- 依据：`deliverables/design-input/明窗-Debug只读观测界面-v1.3.md`、v2.0 五工具契约/A1–A8、item 128（设备摘要栏移除/右栏入口）、item 131（旧 D1/D4 人工调试入口清理）、`docs/ARCHITECTURE.md` 评审约定。
- 范围：窗口侧只读观测（三处展示 + 四场景）与证据工具；v1.3 整改（B1/N1）新增 Host 内部 shell-only 只读投影（`devices.state.recent.snapshotExcerpt` / `debugOperations`），从 Host 已有快照/实验/会话记录生成有界正文摘要，**不新增公开动作、不新建调试会话、不向目标发命令、窗口零 `debug.*`**。未改五工具/授权/快照契约，未接真机、未跑真实 OpenOCD、未打开真实串口/SSH、未 push/合 main/打包/安装，未碰 `debug-d0`、`rune-recon`。
- 证据：`deliverables/evidence/v13-readonly/`（10 张真 Electron 截图 + 报告、UI/MCP/归档对照、零请求调用快照、入口审计、定向/全量测试原文、变异、编码、12KB）。

## 0. v1.3 整改记录（B1/N1，2026-12-19）

独立评审（`deliverables/U-调试专项-Debug只读观测-v1.3-评审.md`，`c4908bc`）唯一阻塞 B1：窗口只读通道只带调试元数据，宿主已有 `variables/tasks/capture.registers/capture.memory/capture.stack` 却全部显示「未采集/未提供」，S3「结束后查看」未达成。本整改只补只读投影与渲染，不加入口/不接设备/不改授权。

| 项 | 整改 |
|---|---|
| **B1 Host 只读正文投影** | `debugTools.operationsFor()`（`host/debug-tool-service.js`）从已存在的会话记录 / 快照 / 实验内存副本生成有界 `snapshotExcerpt`：`source`（pc + 最近 ELF 符号；无 DWARF/行表时行号/上下文单独标未采集）、`variables`/`tasks`、`capture.registers` 原值、`capture.memory` 小切片、`capture.stack` 前 8 字、`stopReason`（按 stopId 对停止事件）、`captureStatus`/`completeness`/`consistency`；实验附 `experimentExcerpt`（条件、verdict/pass、valid/abnormal/invalid/passed 计数、异常样本引用 `experiment:<id>#sample:<n>`）。`recentProjectionOf`（`host/device-actions.js`）把同一次查询的操作列表与摘要放进既有 `devices.state.recent`（`debugOperations` + `snapshotExcerpt`/`experimentExcerpt`）。 |
| **边界与上限** | 只读 `sessions/closedSessions/snapshots/experiments` 的已有副本；不调用 `command()`、不建会话、不连目标、不暂停/恢复/补读。按 project/device/session/generation 裁剪，运行号变化标 `staleRun`；每设备最近 16 次操作，单快照寄存器 24/变量 8/任务 2/内存 2 块×64B（总量 128B）/栈 8 字/缺失 16；每次响应快照摘要总预算 16 KiB，超预算的旧条目只留元数据（`excerptOmitted`）；过期/淘汰/未匹配/无快照如实返回。 |
| **UI 渲染** | `renderDebugRecordScene` 优先渲染 `snapshotExcerpt`：PC + 最近符号（`app_main+0x2b`）、ELF ref/sha256/match、变量/插桩值、寄存器原值、内存切片、停止原因、完整性与一致性；行号/上下文单独标「未采集（Host 无 DWARF/行表）」，不再与变量/寄存器的「未提供」混写。`experimentExcerpt` 渲染条件/判定/计数/异常样本引用。只有投影明确 `expired/evicted/mismatch`、无快照或旧 Host 未返回摘要时才保留缺口文案。新事件不抢占阅读、展开/收起仍零 Host 请求、零人工调试按钮。 |
| **N1 有界操作列表** | 同一 `devices.state.recent.debugOperations` 通道给最近 16 次操作元数据，窗口按 operationId 合并（无 operationId 用 Host `operationKey`），轮询之间完成的动作可补进过程记录。未新增常驻轮询或第二套日志。 |

整改后同一 `snapshotId` 的 **MCP `debug_inspect.read` / 窗口投影 / UI DOM** 三方正文一致（寄存器 pc/ps/a1、变量 `rx_count`、PC/最近符号），S3 结束后展开旧 capture 仍显示寄存器原值而非 gap：见 `operation-crosscheck.json` 的 `content` 段与 `shots/V13-S3-AFTER-END-*.png`、`shots-report.json` 的 `scene.snapshot` 探针。**本整改不宣称评审通过**；交回同一独立评审员定点复核 B1/N1 后再专家复审。

## 0.1 专家复审返工（2026-12-19）

嵌入式专家复审结论：**B1 已关闭；v1.3 整体验收暂不通过**，三项必须处理。本轮逐条落实如下；只改窗口只读投影、Host 内部只读投影与测试/证据，不接设备、不改五工具授权/快照契约，窗口仍零 `debug.*`。

| 专家点 | 修法 | 证据 | 未验边界 |
|---|---|---|---|
| **P1（阻塞合入）自然发现刷新不可漏**：首读为空、或 close 后设备签名不变时，窗口可能一直跳过 `devices.state`，短调试整轮漏报，快照 TTL 过期也不撤回。 | `PaneDebugStatusModel.refresh` 不再按设备目录签名跳读：有串口会话且文档可见时，既有 2s 发现轮询每拍读一次 `devices.list` + 每台匹配设备至多一次 `devices.state`（有界；没有新增常驻扫描、第二套日志或计时器）。Host 操作列表与快照 TTL 状态因此最迟下一拍可见。 | 单测：首读为空 → 两次刷新之间完成两轮 open→capture→复验→close，自动补齐 8 条、去重、close 后 TTL 过期撤回正文；真 Electron `V13-S5-NATURAL-DISCOVERY`（8 条、接收端 0 条、展开前后 Host 调用 26→26）、`V13-S5-NATURAL-TTL-WITHDRAW`（两条 capture 均 `expired`、寄存器 0、22→22）；`evidence/v13-readonly/s5-natural-discovery.json`。 | 真实 Agent + 真实 MCP 客户端 + 真 Electron 运行期端到端仍未做；“限时”是剧本/单测的 2s 轮询断言，不是实机时延测量。 |
| **P1 持久归档正文同源**：跨查脚本用内存审计替身核 ID，不能证明**持久归档**正文与窗口同源。 | `test/v13-readonly-crosscheck.mjs` 改用真实 `HostAuditLog` + `JsonFileDocumentStore` 写临时 `host-audit.json`；写后换新 store **重新打开**归档，按归档里的 `snapshotId` 再走 MCP `debug_inspect.read` 解析正文，与窗口投影/UI DOM 同值。**结论明确缩小**：归档按契约只存 `operationId/snapshotId/core/stage` 等白名单引用，正文在 Host 快照存储（内存，受 TTL/条数上限约束）；“同源”指引用同源且可按 `snapshotId` 解析回同一正文，不是正文持久化。 | `operation-crosscheck.json` 的 `archive` 段：`reopened=true`、`sameSnapshotAsWindow=true`、`archiveStoresReferenceOnly=true`、`resolvedByArchivedSnapshotId.sameAsWindow=true`；既有 `snap-1` 三方圆值断言保留。 | 归档不是可离线重放的正文库；Host 重启或快照被 TTL/条数淘汰后，归档只能证明“当时引用过哪份快照”，不能恢复正文。报告不把该结论扩大到正文持久化。 |
| **P2 截断用例补齐与文案**：单记录环形截断 `truncated` 可能 false、壳投影丢 `total`；集合级截断与预算省略文案不完整。 | Host `appendOperation` 维护 `operationTotal/operationDropped`，`operationsFor` 返回原始 `total`/`omitted`/`truncated`（单记录环形截断不再 false）；`debugOperationsOf` 保留 `total`/`omitted`；窗口视图带 `recordsTotal/recordsTruncated`，UI 仅在窗口覆盖不足时显示「窗口已收录 N 条，共 M 条」；快照摘要的 `tasks` 补 `truncated`，窗口对变量/寄存器/任务/缺失集合分别给集合级截断提示，`excerptOmitted` 改用「16 KiB 预算已用完」的专门文案。 | 单测：17 次操作 `total=17/returned=16/truncated/omitted=1`；超 16 KiB 时 8 条 `excerptOmitted`、附带摘要 14797 B ≤ 16384；UI 出现「共 17 条」「16 KiB」。`operation-crosscheck.json` 的 `truncation` 段（独立 project-b/设备隔离，不污染 snap-1）。 | 16 KiB 预算只累加 `snapshotExcerpt`，实验摘要另有独立硬上限但不计入该预算；属既有有界策略，本轮未做性能实验。 |

## 1. 改动摘要

| 文件 | 改动 |
|---|---|
| `host/debug-tool-service.js` | **整改新增**：会话记录内有界操作日志（最近 16 条，N1）与 `operationsFor()` 只读投影；从已有快照/实验生成有界 `snapshotExcerpt`（源码 PC/符号、变量/任务、寄存器、内存/栈小切片、停止原因、完整性/一致性）与 `experimentExcerpt`（条件/判定/计数/异常样本引用）。无公开动作、无会话/进程/目标命令、无 `debug.*` 调用。**返工新增**：`operationTotal/operationDropped` 保留单记录环形截断的原总数，`operationsFor` 返回 `total/omitted/truncated`；任务集合补 `truncated` 标记。 |
| `host/device-actions.js` | **整改新增**：`recentProjectionOf` 把 `operationsFor()` 的 `debugOperations` 与快照/实验摘要放进既有 `devices.state.recent`；仍只读 `debugTools` 已有内存，不发调试命令。**返工新增**：`debugOperationsOf` 保留 `total`/`omitted`，窗口不再把截断列表当全集。 |
| `client-src/model/device-status-model.js` | 新增只读过程记录模型：按 operationId 合并重复采样/阶段推进，无操作号时用 Host `operationKey`，再退回动作/阶段/时间/快照/文本哈希；每条记录保留 Host 已有字段（action/phase/core/restore/snapshot/stop/evidenceRef/generation/runId），每设备上限 64 条。消费 `recent.debugOperations` 与 `snapshotExcerpt`/`experimentExcerpt`（N1/B1）。新增 `paneDebugStopStateOf` 与每会话唯一「正在阅读」键 `toggleReadingRecord`（纯本地，不发 Host 请求）。**返工（P1/P2）**：`refresh` 每拍为每台匹配设备读一次 `state`，不再按设备目录签名跳读；视图带 `recordsTotal/recordsTruncated/recordsLimit`；记录保留 `excerptOmitted`（预算省略）供 UI 精确标缺口。 |
| `client-src/ui/device-status.js` | 新增 `renderPaneDebugRecords`：所属会话 pane 内的过程记录 + 原生 details 就地展开的只读现场。**整改后优先渲染 `snapshotExcerpt`**（源码 PC/最近符号、变量/插桩、寄存器原值、内存切片、停止原因、完整性/一致性）与 `experimentExcerpt`（条件/判定/计数/异常样本引用）；行号/上下文单独标「未采集」，只有 `expired/evicted/mismatch`、无快照或旧 Host 无摘要时才保留缺口文案，不伪造值。停止/清理三态在标题与现场分开显示；chip/hint/record/scene 增加 `data-dsh-debug-session` / `data-dsh-debug-generation` 关联属性。**返工（P2）**：变量/寄存器/任务/缺失集合分别显示「共 N、仅显示前 M」；`excerptOmitted` 显示 16 KiB 预算原因；记录列表显示「最近 N 次/共 M 次」。 |
| `client-src/ui/terminal-view.js` | 在所属会话 pane 的终端时间线上方挂过程记录；SSH 终端模式保持原样，不新增高度。 |
| `client-src/ui/panel.js` | 展开/收起记录只调用 `PaneDebugStatusModel.toggleReadingRecord`（本地阅读键），不触发刷新。 |
| `client-src/lib/i18n.js` | zh/en 对称新增过程记录/只读现场/停止三态/缺口文案与「调试会话/代次」字段（记录标签由「调试中」改为「调试操作」，避免把历史操作误读成当前状态）。 |
| `client-src/lib/panel-css.js` | 过程记录与只读现场样式；收起时紧凑，展开时最高 `min(60vh, 560px)`，不再把源码/缺口区挤进 240px 滚动条。 |
| `client.js` | `node scripts/build-client.mjs` 重建（生成区与源码一致）。 |
| `test/v13-readonly-observation.test.mjs` | 10 项离线回归：记录合并/上限、阅读键与新事件不抢占、停止三态、现场字段与缺口/过期/淘汰、复验条件/结果/异常、无人工按钮、窗口关闭/重开不改调试状态、真挂载层（jsdom + React + 真 `client.js`）展开/收起零请求、真 `debugTools` + 假 OpenOCD 的窗口只读隔离与 UI/MCP/审计回调同 operationId 对照。**整改扩展**（不增加用例数）：摘要可用时显示寄存器/变量原值且不再出现对应缺口、行号单独标未采集；`debugOperations` 补回遗漏操作；真 `debugTools` 下 S3 关闭后旧 capture 仍显示寄存器原值。**返工扩展（P1/P2）**：自然发现首读为空/签名恒定两轮 TX 与 TTL 撤回；17 次操作原总数/截断标记；>16 KiB 预算省略与集合级截断文案。 |
| `scripts/v1.3-readonly-observation/scenarios.mjs` | 四场景原 8 个 + 返工 2 个，共 10 个真 Electron 剧本：S1 未发起/回看旧现场、S2 全程无人点击双栏、S3 结束后查看/新事件不抢占、S4 停止中/清理完成/恢复未确认。**整改扩展**：剧本 Host 提供与 Host 同形的 `debugOperations`/`snapshotExcerpt`/`experimentExcerpt`；探针增加 `scene.snapshot`（PC/符号/行号/寄存器/变量/内存/复验）。**返工新增**：`V13-S5-NATURAL-DISCOVERY`（首读为空、签名恒定、两轮 TX 自动补齐 + 展开零请求）与 `V13-S5-NATURAL-TTL-WITHDRAW`（TTL 到期自动撤回），探针增加集合截断/预算省略字段。 |
| `scripts/v1.3-readonly-observation/mutations.mjs` | 6 条生产行为变异：窗口发起调试、人工停止按钮、展开触发补读、新事件覆盖阅读键、伪造寄存器值、停止冒充完成。 |
| `test/v13-readonly-crosscheck.mjs` | 证据辅助：真 `debugTools` + 假 OpenOCD + 合成 ELF 符号表；输出同一 `snapshotId` 的 **MCP `debug_inspect.read` / 窗口投影 / UI DOM** 正文对照（寄存器 pc/ps/a1、变量 `rx_count`、PC/最近符号、行号缺口），以及 UI/MCP/归档同 operationId 标识符对照与 S3 关闭后旧现场断言（不参与 `npm test` 的 `*.test.mjs` 收集）。**返工**：归档改用真实 `HostAuditLog` + 磁盘 `host-audit.json`，重新打开后按 `snapshotId` 解析正文；新增独立项目的 17 次操作/超 16 KiB 预算截断对照。 |
| `scripts/v1.3-readonly-observation/extract-evidence.mjs` | 证据抽取器：从 `shots-report.json` 可复跑生成 `scenario-results.json`、`s3-old-scene.json` 与 `s5-natural-discovery.json`，替代此前手工整理；断言不成立时拒绝生成。 |
| `scripts/u36/capture/main.mjs`、`steps.mjs` | 证据工具扩展 `hostCalls` 步骤：只记录当前剧本主机调用快照，不产生新请求；其余行为不变。 |
| `docs/MCP-TOOLS.md` | S11 增补 v1.3 item 130 只读过程记录/现场口径（窗口仍零 `debug.*`）。 |
| `deliverables/U-调试专项-Debug只读观测-v1.3.md`、`deliverables/evidence/v13-readonly/*` | 本报告与证据。 |

Host 侧：五工具动作/授权/grant/快照 TTL 契约与 `app/`、`mcp/`、`shell/` 无改动；整改只在 `host/debug-tool-service.js` 增加内部只读投影方法、在 `host/device-actions.js` 的既有 `devices.state` 附加字段。窗口仍只调用 `devices.list` / `devices.state` 两个既有只读设备投影，零 `debug.*`。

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
- **自然发现（P1 返工）**：有串口会话且文档可见时，既有 2s 轮询每拍读一次目录 + 每台匹配设备至多一次状态；不按设备签名跳读。两次刷新之间完成的整轮 TX（open→capture→复验→close）都会在下一拍补进记录并按 operationId 去重；快照 TTL 到期后同一批记录保留、正文撤回。没有新增常驻扫描、第二套日志或计时器；窗口仍零 `debug.*`。
- 烧录日志/进度走原路径（`serial.flash` 的 flash 行与进度），未改；T2 的串口/SSH 回归 82/82 通过。

### 2.3 只读现场

- 点击一条记录用原生 `<details>` 就地展开：时间/核/停止编号/停止原因/完整性/恢复结果/来源/证据引用/前后状态；停止类记录另列停止/清理状态与清理结果。
- **源码位置及上下文（B1）**：Host 只读投影从快照寄存器取 `pc`，从当前/已关闭会话保留的 ELF 符号表找最近符号（如 `app_main+0x2b`），并给 ELF ref/sha256/`match=unverified`。Host 只解析符号表、没有 DWARF/行表，因此行号/上下文**单独**标「未采集：Host 仅解析 ELF 符号表，不含 DWARF/行表」，与变量/寄存器的「未提供」分开。
- **已采变量与插桩值（B1）**：显示快照里实际解码的变量名/值/地址/大小/符号匹配；单变量最多展示前 8 字节，超出标「仅前 8 字节」；本次 capture 未包含变量时标「未采集：本次 capture 未包含变量」。
- **硬件寄存器原值与位域（B1）**：显示快照 `capture.registers` 的原值（pc/ps/a1 等）与未采到的寄存器/原因；位域定义不在 Host 快照里，仍标「未提供：Host 未提供寄存器位域定义」，不推断。
- **内存/栈（B1）**：最多 2 块 × 64B（总量 128B）内存小切片与栈前 8 字，标明截断。
- **停止原因（B1）**：按快照 `stopId` 在 Host 停止事件里找原因（如 `capture（stop-snap-…）`）；事件里没有该 stopId 时标「未匹配」，不把 action/before/after 猜成原因。
- **复验（B1）**：`debug.experiment` 记录显示 Host 已有实验摘要的条件（trigger/compare/repeat/timeout/onGap）、verdict/pass、valid/abnormal/invalid/passed 计数与异常样本引用（`experiment:<id>#sample:<n>`）；实验被淘汰/作用域不匹配/尚未产生结果时分别如实标注。
- **缺口兜底**：只有快照 `expired/evicted`、作用域 `mismatch`、本操作无快照或旧 Host 未返回摘要时，才保留「未采集/未提供/已过期/已淘汰」；不伪造十六进制值/变量名/verdict。**P2 返工**：①窗口累计记录数不足 Host 总数时，记录标题区显示「窗口已收录 N 条，共 M 条」，不再把 16 条环形上限当全集；②变量/寄存器/任务/缺失项只要集合被截断，分别显示「共 N 个/项，仅显示前 M 个/项」；③Host 明确因单次响应 16 KiB 摘要预算省略时（`excerptOmitted`），显示「摘要超预算未附带（16 KiB 预算已用完）」并提示可用 MCP `debug_inspect.read` 按 `snapshotId` 读取完整正文，不再误写成「旧 Host 或非 capture 操作」。
- **新事件不抢占**：阅读键只存在窗口模型；新记录默认收起，正在阅读的旧记录保持展开且内容仍是旧 operationId/snapshotId（单测 + `V13-S3-NEW-EVENT` + 真挂载层）。
- **展开/收起零请求**：只改本地阅读键；`V13-S1-OLD-SCENE` 的 Host 调用快照 9→9（含新增操作列表的同一次 `devices.state`，不新增请求），`V13-S3-AFTER-END` 为 12→12→12；单测断言 toggle 前后调用数不变。
- 关闭窗口/重开：只清本地定时器/订阅，不发 Host 请求；重开模型仍从 Host 读到同一反馈与操作列表。浏览/关闭不改变调试状态，也不提供停止/恢复动作。

## 3. 四场景结果（真 Electron 1440×900 + 剧本主机）

截图与逐步骤探针原文：`deliverables/evidence/v13-readonly/shots/`、`shots-report.json`、`scenario-results.json`、`capture.log`。

| 场景 | 剧本/步骤 | 实测结果 |
|---|---|---|
| **Agent 尚未发起** | `V13-S1-IDLE`：打开界面、s1↔s2 切换会话、等 2.6s；`V13-S1-OLD-SCENE`：只有旧 capture + 旧 close 记录，展开/收起；隔离测试：真 `debugTools` + 假 OpenOCD | 0 调试 chip/hint/记录；两树行仍在线；窗口调用只有 `devices.list/state`、`sessions.*`、`ports.list`、`ssh.*`，`debug.*` **0**；旧 capture 记录展开后显示 Host 已有快照的 PC/符号、变量与寄存器原值（行号单独标未采集），展开 Host 调用 9→9，零调试按钮；隔离测试中壳路径 `debug.session/control/inspect/experiment` 全部 `host/internal` 拒绝，`sessions=0`、适配器进程 0；授权 Agent（MCP 令牌）仍可 `open→capture`，窗口用同一 feedback/操作列表观察。 |
| **全程无人点击** | `V13-S2-NO-CLICKS`：LoRa 双栏；剧本按 Host 已有反馈推进 open(waiting)→resume(core=halted)→capture→experiment(completed)；人只切分栏/看日志 | s1 过程记录 **4** 条（等待/停机/取证/复验），s2 **0** 条不串台；捕获记录带快照正文摘要，复验记录带条件/判定/计数；两张会话卡在线（树行有在线圆点）；无等待人工处理的步骤；`debug.*` 0；Host 调用 30 次全部是只读发现/会话投影（返工后每拍每设备一次 state，数量随有界轮询增加）。 |
| **调试结束后才查看** | `V13-S3-AFTER-END`：先 capture 留下旧现场，随后 close；再展开/收起旧 capture；`V13-S3-NEW-EVENT`：展开旧记录后到达新的 halt 记录 | 结束后 pane 无「调试中」；记录 2 条（capture + close）；展开旧现场显示同一 `op-after-cap-01` / `snap-after-01` / 会话 `dbg-lora-tx` / 代次 `1` / `restore=resumed` / `captureStatus=complete`，并显示 **PC `0x42015a2b` + 最近符号 `app_main`、寄存器 pc/ps/a1 原值、变量 `rx_count=0x2a`/`tx_dropped=0x00000000`、内存切片、停止原因 `capture`**；行号单独标未采集，只有位域定义标未提供。Host 调用 12→12→12；新事件后旧记录仍展开且 operation/snapshot/正文不变，新记录默认收起。 |
| **通过对话停止** | `V13-S4-STOPPING`（phase=closing）、`V13-S4-CLEANUP-COMPLETE`（succeeded+resumed）、`V13-S4-RESTORE-UNVERIFIED`（succeeded+core=unknown/restore=unverified） | 停止中：局部提示「停止中」+ 记录标签 `stopping`，不显示「调试中」，无停止按钮；清理完成：提示收起，记录标「清理完成」并写明逐项清理明细未提供；恢复未确认：提示「恢复未确认」，不出现「已停止」，无恢复按钮。窗口关闭/浏览不改调试状态由单测覆盖。 |

**P1 返工补充剧本（不属于四场景清单，专门验自然发现）**：

| 剧本/步骤 | 实测结果 |
|---|---|
| `V13-S5-NATURAL-DISCOVERY`：LoRa 双栏；`devices.state` 首读为空；`devices.list` 每拍返回同一份设备目录（签名恒定）；空读屏障后剧本分拍推进两轮 TX（open→capture→复验→close）；人只打开分栏，不点刷新/记录、不 force、不重挂载，第二轮清理完成后展开第一条 capture。 | s1 **8** 条记录（两轮各 4 条，operationId 无重复）、s2 **0** 条不串台；标题行无 chip/hint（两轮都以 close 结束）；两条 capture 均带快照正文（PC `0x42015a2b`、寄存器 3 条），复验带条件/判定；展开前后 Host 调用 **26→26**，`debug.*` **0**。 |
| `V13-S5-NATURAL-TTL-WITHDRAW`：同上两轮；随后剧本模拟 Host 快照 TTL 到期（同一批 operationId、摘要变 `expired`），窗口不点击，等下一拍后展开旧 capture。 | 记录仍 **8** 条（不因 TTL 丢记录/重复）；两条 capture 的 `snapshotExcerpt.state=expired`、寄存器 **0** 条、变量/寄存器缺口均标「已过期，无法回看」；不再显示旧十六进制值；展开前后 Host 调用 **22→22**，`debug.*` **0**。 |

## 4. 禁止从明窗发起调试

原始审计：`deliverables/evidence/v13-readonly/path-audit.txt`。

- **窗口侧零 debug 动作**：`client-src` 只有两处字符串比较 `action === 'debug.session.close'`（只读解除判定），没有任何 `debug.*` 调用；窗口模型的 Host 读调用仅为 `DEVICE_READ_ACTION_NAMES.LIST/STATE`。
- **菜单/快捷键/命令/preload/IPC**：`shell/`、`app/` 无 `Menu`/`globalShortcut`/`accelerator`/`registerShortcut`/`before-input-event` 调试入口（命中仅注释/React vendor）；无调试专用 preload/IPC 通道。
- **真实窗口调用**：10 个 Electron 剧本的 Host 调用并集 = `devices.list, devices.state, ports.list, sessions.activate, sessions.list, ssh.guard.get, ssh.profiles.list`；`debug.*` 计数 **0**；无 `serial.write/serial.read/logs.read/serial.raw.read`。
- **Host 边界**：窗口壳路径（root+shell）调用 `debug.session/control/inspect/experiment` 一律 `host/internal`，不触发适配器；`debugTools.stats().sessions=0`、调试器进程 0；授权 Agent 经 `/mcp` 的 `dispatchDebug` 仍可发起，窗口自动显示同一反馈（隔离测试）。
- **无人工控制入口**：无新建调试会话/附加探针/启动/重发/重试/代发；无暂停/继续/单步/停止/断点编辑/读写寄存器/接管/实验取消；无人工 Watch 配置/采集建议/复制复查/提交 Agent/手动比较/确认放行/独立工作台。记录/现场内按钮数为 0（快照或 operation 证据）；只有既有的日志/历史证据入口与只读刷新在 chip 上，二者都只打开已有查看器/重读设备投影。
- 普通串口「暂停」是暂停日志自动滚动，不是 CPU 停机；串口发送、SSH 输入/输入权仲裁、设备管理、烧录按既有规则保留。

## 5. UI / MCP / 归档对照（标识符 + 正文）

`test/v13-readonly-crosscheck.mjs`（真 `debugTools` + 假 OpenOCD 子进程 + 合成 ELF 符号表；窗口模型只读 `devices.list/state`）输出见 `deliverables/evidence/v13-readonly/operation-crosscheck.json`。

### 5.1 同一 `snapshotId` 的正文三方对照（B1）

| 字段 | MCP `debug_inspect.read` | 窗口只读投影 `snapshotExcerpt` | UI DOM | 一致 |
|---|---|---|---|---|
| snapshotId | `snap-1` | `snap-1` | `snap-1` | ✅ |
| registers pc/ps/a1 | `0x42015a2b` / `0x00060920` / `0x3fcdb1a0` | 同 | 同（`data-dsh-scene-register`） | ✅ |
| variable `rx_count` | `0x3fcdb1a0` | 同 | 同（`data-dsh-scene-variable`） | ✅ |
| source pc / symbol | —（inspect 不返回源码位置） | `0x42015a2b` / `app_main` | 同 | ✅（投影/UI） |
| source line | — | `line.available=false`（`no-line-table`） | `data-dsh-scene-source-line=not-captured` | ✅（行号单独标未采集） |
| variables/registers 缺口 | — | — | 无 gap 节点（只有位域定义未提供） | ✅ |
| S3 关闭后旧 capture | — | `snapshotExcerpt.available=true`，pc/变量仍可读 | 旧记录显示寄存器/变量原值、无对应 gap | ✅ |

### 5.2 标识符 / 归档对照

| 字段 | MCP 返回 | 窗口只读反馈 | UI 过程记录 | Host 审计（持久归档 `host-audit.json`，重新打开） | 一致 |
|---|---|---|---|---|---|
| operationId | `op-cross-cap` | `op-cross-cap` | `op-cross-cap` | `op-cross-cap` | ✅ |
| snapshotId | `snap-1` | `snap-1` | `snap-1` | `snap-1` | ✅ |
| sessionId | `dbg-1`（open） | `dbg-1` | `dbg-1` | —（审计白名单不含） | ✅（MCP/反馈/UI） |
| generation | `1`（open） | `1` | `1` | — | ✅（MCP/反馈/UI） |
| action / phase | `debug.control/capture` / `succeeded` | `debug.control.capture` / `succeeded` | 同反馈 | 审计 `debug.control` / `succeeded` | ✅ |
| core / restore | `running` / `resumed` | `running` / `resumed` | `running` / `resumed` | 审计有 core=0 阶段信息 | ✅ |
| close operationId | — | `op-cross-close` | `op-cross-close` | `op-cross-close` | ✅ |

单测同时断言 capture 审计的 `details.snapshotId` 等于 MCP/窗口的 snapshotId，open/capture/close 三个 operationId 在归档里齐全；UI 记录保留 open/capture/close 三条（N1 有界操作列表），close 后 `active=false`、停止态 `cleanup-complete`。

### 5.3 持久归档同源（P1 返工，结论缩小）

`operation-crosscheck.json` 的 `archive` 段来自**真实归档路径**：`HostAuditLog` + `JsonFileDocumentStore` 写入临时目录的 `host-audit.json`，写完用**新的 store 重新打开**并读回归档行，再按归档里的 `snapshotId` 走 MCP `debug_inspect.read` 解析正文。结果：

| 项 | 结果 |
|---|---|
| 重新打开归档 | `reopened=true`，读到 `debug.control`（`op-cross-cap`）与 `debug.session`（`op-cross-close`）两行；capture 行 `outcome=succeeded`、`details.snapshotId=snap-1`、`core=0`、`stage=complete` |
| 归档 ↔ 窗口同 snapshotId | `sameSnapshotAsWindow=true`（归档 / MCP / 窗口摘要 / UI DOM 同一 `snap-1`） |
| 归档内容边界 | `archiveStoresReferenceOnly=true`：归档行中不含 `0x42015a2b` 或 `rx_count`，只有白名单元数据；**正文在 Host 快照存储（内存，受 TTL/条数上限约束）** |
| 按归档引用解析正文 | `resolvedByArchivedSnapshotId.inspectOk=true`，寄存器 pc/ps/a1 与变量 `rx_count` 同窗口/UI 同值（`sameAsWindow=true`） |

**结论按专家要求缩小**：持久归档同源 = “归档里的引用与窗口反馈同源，且该引用可按 `snapshotId` 解析回同一份正文”；不是“正文被持久化进归档”。Host 重启或快照被 TTL/条数淘汰后，归档不能恢复正文，只能证明当时引用过哪份快照。既有 `snap-1` 三方同值断言（§5.1）保留不变。

## 6. 零硬件请求 / 零调试调用证据

- `V13-S1-OLD-SCENE`：展开前/展开后 Host 调用快照完全一致（9 条：`ssh.guard.get,ports.list,sessions.list,ssh.profiles.list,devices.list,devices.state,sessions.activate,sessions.list,devices.list`）；新增的 `debugOperations`/`snapshotExcerpt` 只是同一次 `devices.state` 响应里的数据，不产生新请求。
- `V13-S3-AFTER-END`：收起→展开→收起三次快照均为 12 条且完全一致；无 `debug.*`。
- `V13-S5-NATURAL-DISCOVERY` / `V13-S5-NATURAL-TTL-WITHDRAW`：展开前后 Host 调用分别为 26→26、22→22；两轮自动补齐与 TTL 撤回都不需要点击/force/重挂载；`debug.*` 均为 0。
- 单测：`toggleReadingRecord` 前后 `rpc` 调用数不变；每拍刷新只有 `devices.list` + 每设备一次 `devices.state`（无额外扫描），零 `debug.*`；真 `debugTools` 隔离用例断言 `created[0].count()` 在窗口读取前后不变（不向目标发调试命令）。
- 10 个剧本 `debug.*` 全为 0；窗口浏览不触发 `serial.read/logs.read/serial.raw.read` 补读。
- 说明：现有 chip 的 details 展开会按 item 128 既有行为重读一次 `devices.state`（只读设备投影，非硬件调试命令）；记录自身的展开/收起不触发任何 Host 调用。

## 7. 测试与编码

所有测试离线隔离：真 `debugTools` + 假 OpenOCD 子进程（本机临时端口/合成数据）、剧本 Host、离线串口/SSH 替身；未接真机/真实口。

| 命令/批次 | 结果 |
|---|---|
| `node --test --test-isolation=none test/v13-readonly-observation.test.mjs` | **10 tests / 10 pass / 0 fail** |
| T1 窗口/模型/五工具回归：`test/v13-readonly-observation.test.mjs test/device-status-ui.test.mjs test/debug-five-rework-r2.test.mjs test/client.test.mjs` | **93 tests / 93 pass / 0 fail** |
| T2 串口/SSH 离线回归：`test/write-data.test.mjs test/serial-service.test.mjs test/ssh-terminal-rpc.test.mjs test/ssh-terminal-input-arbiter.test.mjs test/terminal-input-arbiter.test.mjs test/ssh-terminal-viewport.test.mjs test/ssh-terminal-viewport-unit.test.mjs test/ssh-terminal-input-ui.test.mjs` | **82 tests / 82 pass / 0 fail** |
| T3 架构/守卫/契约：`test/architecture.test.mjs test/architecture-guard-mutations.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs test/mcp-face.test.mjs test/driver-contract.test.mjs` | **122 tests / 122 pass / 0 fail** |
| 跨查（`node test/v13-readonly-crosscheck.mjs`） | **archive.reopened=true / sameSnapshotAsWindow=true / resolvedByArchivedSnapshotId.sameAsWindow=true**；**truncation：17 次操作 total=17 / returned=16 / truncated=true / omitted=1，8 条预算省略，附带摘要 14797 B ≤ 16384**；既有 snap-1 三方圆值断言通过 |
| 变异（`node scripts/v1.3-readonly-observation/mutations.mjs`） | **6/6 全部被定向用例捕获；源码 SHA-256 全部逐字节还原**（原始输出 `mutations.txt`） |
| `test/encoding.test.mjs` | **5 pass / 1 fail**：唯一失败为基线 `4f74a5b` 带入的 `deliverables/design-input/rereview-125/budget.mjs` 与 `deliverables/evidence/debug-five/rework-r3/adapted/budget.mjs`（`git ls-files --eol` 为 `i/none`），与 item 131 报告一致；本单元新增/修改文件均被 `.gitattributes` 钉住且 LF 入库 |
| 全量 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`，带 `GIT_DIR`/`GIT_WORK_TREE` 指向本 worktree） | **2024 tests / 2006 pass / 8 fail / 10 skipped / exit=1**（`duration_ms 453194.763806`，原始输出 `full-test.txt`）；8 红与 item 131 基线逐条同名：`ensure-electron` 4 项（已装 Electron 45.7.0 vs 固定 44.12.2）、`host-composition` 2 项、`intermittent-tools` 1 项、`encoding` 1 项（上述两个 `budget.mjs` 的 `i/none`）。本单元新增 10 项全部通过，无新增红、无用例删除 |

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

- **未接真机/真实 OpenOCD/真实串口/SSH**：Electron 截图与 10 个剧本使用 `scripts/u36/capture` 的剧本主机（隔离假数据）；五工具隔离使用假 OpenOCD 子进程（真子进程、本机临时端口、合成数据）。既有真实 S3 证据仅作历史基线，未重跑。
- **自然发现（P1 返工）的边界**：窗口每 2s 一拍，因此“限时内补齐”= 最迟下一拍（剧本/单测断言的是轮询语义，不是实机时延）。真实 Agent + 真实 MCP 客户端 + 真 Electron 运行期的端到端仍未做；轮询期间 Host 端每个匹配设备每拍会重算一次快照摘要（有界但非零成本），本轮未做性能实验。
- **持久归档（P1 返工）的边界**：`host-audit.json` 按契约只存引用（`snapshotId`/`operationId`/`core`/`stage` 等），正文在 Host 快照存储（内存，受 TTL/条数上限约束）。因此 §5.3 的结论是“归档引用同源 + 可按 snapshotId 解析回同一正文”，不是“正文持久化”；Host 重启/快照淘汰后归档不能恢复正文。
- **窗口只读投影的边界（整改后）**：`devices.state.recent` 现在带 `snapshotExcerpt`/`experimentExcerpt` 与有界 `debugOperations`，数据全部来自 Host 已有快照/实验/会话记录；仍不提供 DWARF/行表，因此源码行号/上下文固定标「未采集」（Host 仅解析 ELF 符号表）。位域定义不在快照契约里，固定标「未提供」且不推断。摘要按 16 KiB/次预算与新→旧装填，超出预算的旧操作只留元数据（`excerptOmitted`）——窗口可继续用 MCP `debug_inspect.read` 读完整快照。**P2 返工的边界**：16 KiB 预算只累加 `snapshotExcerpt`，实验摘要另有独立硬上限但不计入该预算；单记录环形上限 16 条，UI 用 Host 原始 `total` 说明省略。没有新增公开动作、Host 路由或 `debug.*` 调用。
- **真实 Agent 进程与真 Electron 窗口联调未做**：隔离测试用真 `debugTools` + MCP 令牌走同一 `dispatchDebug` 反馈形状；四场景与两个 P1 返工剧本用剧本 Host 合成与 Host 同形的 `debugOperations`/摘要；真实 MCP 客户端接入窗口运行期的端到端留待后续。
- **烧录分阶段日志**：沿用既有实现，本单元未改；只由 T2/全量既有用例回归，没有新增烧录剧本。
- 记录按 Host 提供的 `observedAt` 排序；Host 未提供代次/运行号时字段留空（不推断）。历史日志查看器/源码查看器没有在本单元重新做端到端（窗口不新增相关入口）。
- 12KB 余量仅 2 B 是既有基线状态；后续任何 MCP 工具面改动都需要先处理预算。
- **评审 N2–N7 处置**：N2（停止提示取最后一条记录）、N3（close 的 cleanup/finalCores 未进投影）、N4（64 条上限/设备消失清理用例偏弱）、N6（报告文字精度，已修正）、N7（窗口级关闭未端到端）记录为**已接受/后续**；N5（`scenario-results.json` 缺入库生成器）本轮已补 `scripts/v1.3-readonly-observation/extract-evidence.mjs` 可复跑生成；N1 已在前一轮整改内处理。

## 10. 提交与工作区

- WIP checkpoint（接手前原样保存）：`3c311ace925c31c6ae59a122b56217dff829e34e`。
- 实现提交：`46cbcc0ceab5015f888b6fdfcc2bd573acce5096`（含代码、`client.js`、测试、剧本、变异/对照脚本、文档、报告与证据）。
- v1.3 整改提交：`ba501765265cb82954f020cd9f78dce5fc85df9f`（B1/N1：Host shell-only 只读正文投影、窗口渲染、操作列表、测试/剧本/证据；本整改不宣称评审通过）。
- 专家复审返工提交：`c8faf056ff35b8c489672fc02347d1c42ab3142c`（P1 自然发现每拍有界读 state、持久归档 reopen 同源、P2 截断补齐；含代码/测试/剧本/证据/报告）。
- 报告回填提交：`8d1bd9d`（仅回填返工提交 sha 与工作区状态）。
- 提交后 `git status --short`：为空（工作区干净）。未 push、未合 main、未打包/安装。

## 11. 复审返工 2（item 130，2026-12-19）

以复核报告提交 `404d6b5` 为基线。下列证据均在 `deliverables/evidence/v13-readonly/`。跨上限用例由真实窗口模型与渲染函数验证，Electron 剧本验证自然轮询及 Host 主动返回过期裁决，两者的覆盖范围不同。

| 项目与现象 | 修法 | 断言与证据 |
|---|---|---|
| P1 第一轮滑出 Host 最近 16 条后，展开的旧现场越过 TTL 仍能看到正文。 | 每次设备读取后遍历该设备最多 64 条缓存。本拍未重新裁决的可用快照按本机 Host 与窗口共用的毫秒时间比较，超过摘要或引用的 `expiresAt` 后清除正文，同步反馈、结果与引用状态。无有效期限、时钟无效或回退到记录观测时间之前时显示无法确认。保留操作号与阅读键。 | `test/v13-readonly-observation.test.mjs` 首项在空读后推进到 20 条，第一轮 capture 保持展开，本拍只含第 2–5 轮。推进 700000 ms 后仍有 20 条，旧现场从 PC 可见变为变量和寄存器均 expired，缓存不含旧值。无期限分支显示 unknown。逐拍仅有一次 list 和一次 state。见 `targeted-tests.txt`。 |
| P2 Host 单拍有截断，窗口已收齐仍误报省略，断档又被写成连续的最近记录。 | 视图保留单拍 `operationsTotal/operationsReturned/operationsTruncated`，缺少 returned 时按本拍数组长度计。窗口按去重后的实际条数与总数比较，只有缺口才提示收录数。 | 同窗 17/17 时单拍仍为 16 条且 truncated 为真，窗口无提示。20/20 亦无缺口。跳过两条后显示“窗口已收录 36 条，共 38 条”。重开 16/17 与 16 KiB 预算省略仍通过。见 `targeted-tests.txt`、`operation-crosscheck.json`。 |
| 分拍验证原先只观察等待后的最终结果，可能跳过首轮与停止中。 | 窗格布置完成后先等一次空读，主进程剧本独立切换模拟 Host 数据，每拍等下一次 TX 自然读取，超时 3500 ms 即失败。探针采集后才推进下一拍，最后才点击展开。 | 真 Electron 44.12.2 共 10/10。两组 S5 均为 0→4→8→8，第二轮同一 close 从 stopping 变为 cleanup-complete，提示数 0→0→1→0。TTL 组再读一拍，两条 capture 各从 3 个寄存器变为 0，变量和寄存器缺口均 expired。双栏调用数 14→18→22→26，单栏 10→13→16→19→22，每拍含既有 sessions.list、一次 devices.list 和每设备一次 devices.state。展开增量均为 0，全部剧本零 `debug.*`。见 `shots-report.json`、`s5-natural-discovery.json` 的 beats 和 `shots/V13-S5-*.png`。 |

验证使用 Node 24.15.0。定向 10/10、T1 93/93、T2 82/82、T3 122/122。隔离副本首轮变异中 M1 触发了新的请求序列断言，诊断文本不匹配。将逐项非法请求检查前移后，原变异脚本 6/6 命中，源码逐字节还原。工具 17 个，12286/12288 B。未增加生产定时器、逐条补读或窗口调试动作。

WSL 全量 `npm test` 共 2024 项，2006 通过、8 失败、10 跳过，退出码 1。去掉耗时后，8 个失败名与 `404d6b5` 及 item 131 两份基线逐项相同，见 `full-test.txt`。全量启动后仅对定向测试补了无期限分支及请求诊断顺序，生产实现未变，最终测试文件另经上述四组与变异复跑。

从原始 `shots-report.json` 重跑 `extract-evidence.mjs` 后，`scenario-results.json`、`s3-old-scene.json`、`s5-natural-discovery.json` 均逐字节一致。10 张 PNG 均为 1440×900。`capture.log` 保留开发窗口 CSP 警告与两次 ResizeObserver 通知告警，全部步骤和 DOM 断言通过。

未接设备、真实 OpenOCD、串口或 SSH。未验证真实 Agent、MCP 客户端与 Electron 同一运行期端到端。归档重开验证依赖同一 Host 内尚有效的快照，未验证 Host 重启、TTL 过期或容量淘汰后恢复正文。未合 main、push、打包、安装或替换。
