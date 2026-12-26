# 明窗 Debug 五工具 整改 R2：trace 游标/幂等/experiment 终态与时钟/资源预算/窗口证据/schema 嵌套

2026-12-19 · 整改单元 R2 · 分支 `yanen-bohoon/debug-product` · 工作区 `debug-d0` · 基线 HEAD `f3607da`

> 本单元只做 **S5、S6、S9、S10、S11、S12、S13** 的离线修复、离线/窗口证据与真实/注入分类纠错。全部结论来自假 OpenOCD 子进程、合成串口/数据/可控注入、隔离 Host 与真实 Electron 窗口（假适配器）；**未接 S3/COM19、未跑真实 OpenOCD `init/examine/reset`、未签发真实 grant、未启动生产 Host、未接真机**。不 push、不合 main、不打包/安装；不宣称评审通过或最终交付。Rune 与 Debug R2 都完成后，按专家要求统一向 item 122 提请复审。

## 1. 结论摘要

- S5/S6/S9/S10/S11/S12/S13 已落地实现、离线回归与证据；R2 反例套件在旧 HEAD `f3607da` 上 **14/14 失败**，在本整改代码上 **14/14 通过**（每条 S5/S6/S9/S10/S11/S12/S13 均有失败→通过证据）。
- 12KB 守卫未改动：`JSON.stringify(TOOLS)` = **12,286 / 12,288 B（余 2 B）**；在守卫内补齐嵌套 schema（items/include/filter/trigger/collect/compare 的 properties/required/enum/min/max），通过压缩工具描述腾出空间；**未私改 12,288、未删工具、未弱化校验**。余量仅 2 B，后续再增 schema 必须先压缩或提请 owner 决定。
- S11 在既有 Electron `[data-sh-device-summary]` 摘要接入结构化结果、真实 `observedAt`、过期/失效与 `snapshotId/evidenceRef`，并用原生 `<details>` 支持真实点击/键盘展开完整结果；真实 Electron 窗口 DOM/截图证据 16/16 检查通过（假适配器、无真机）。
- S13 补齐资源采样模板并在离线隔离 Host/假 OpenOCD 上采到未启用、空闲、trace、实验、close 后 60 秒五态样本（Host/工具树 RSS、CPU、句柄、监听/订阅、缓冲、丢失）；真实 S3 60 秒与带残留 bp/wp 的真实硬件核验明确标 **未验/unknown**。
- 所有改动仅本地提交；未 push、未合 main、未打包/安装；`deliverables/evidence/debug-s3-demo-2/` 未跟踪 WIP 原样保留。

## 2. 逐项处理表（S5、S6、S9–S13）

| 项 | 原反例（复核记录） | 修复 | 离线测试与失败→通过证据 | 保留边界 / 未验 |
|---|---|---|---|---|
| **S5 [P1]** trace `after/nextCursor` 语义相反，静默漏事件 | `limit=1` 首次 seq1/nextCursor2，第二次取到 seq3，漏 seq2；真实 2B JSON readB nextCursor=2 → readC seq=3；空读返回 nextSeq+1；双读者断言过弱 | 统一 exclusive-after：`read` 返回严格晚于 `after` 的 seq；`nextCursor` = 最后已交付 seq（无事件时保持调用方 `after`）；`status/stop` 终止游标同为最后 seq；响应带 `cursorSemantics`；两读者各自携带游标；重复同 `after` 返回同页由 seq 去重；缓冲覆盖仍以 `gaps` 明确 | `test/debug-five-rework-r2.test.mjs` S5：3 事件 limit=1 分页完整读 1/2/3、回传 nextCursor 不漏；空读保持 0 且新增首事件不漏；同 after 重复页；双读者独立游标；真实 2B JSON readC 首条 seq=3 反例与修复后 after=1 得 seq2；旧 HEAD 该用例失败，新代码通过；变异 M1 变红 | 真实 2B JSON 为历史基线，本单元**未重跑真机**；游标语义正确性由离线合成与历史数据复验；真实设备事件序列未重新采集 |
| **S6 [P2]** 幂等未覆盖 trace/experiment，缓存不按主体隔离/无重启对账 | `trace.start`/`experiment.start` 不调用幂等；控制缓存 key 仅 project+requestId；淘汰不区分在途；重启无不确定操作对账 | `idempotent` 统一覆盖 `open`/`capture`/控制/`trace.start`/`experiment.start`，key = 可信主体（验证后 token `clientId` 或 root 身份）+ 项目 + 目标（会话/代次/设备）+ `requestId`；同号同参返回原 operation/结果，异参 `request_conflict`；淘汰跳过 `running`；`trace.start`/`experiment.start` 要求 `requestId`；隔离根 `debug-request-ledger.json` 只记未确认在途项，重启后标 `unknown`，同号重试返回 `state_unknown/operation-reconciliation-required` 不自动重放（已确定结果仅本进程缓存） | R2 S6：trace/experiment 同号重试返回同一 `traceId/experimentId` 且订阅计数仍为 1；异参冲突；两个同项目令牌同 requestId 隔离且各自建立 trace；模拟重启（旧服务在途 + 新服务同 HOME）先对账且新适配器请求计数不变；旧 HEAD 失败，新代码通过；变异 M2 变红 | 重启对账为隔离根台账 + 新服务实例复验，未做真实 Host 崩溃/断电注入；台账不持久化已确认结果（已确认完成/失败由进程内缓存提供），重启后无结果在途项按 unknown 保守处理；真实硬件控制未重跑 |
| **S9 [P2]** experiment 终态、计数、时钟、取消后结果 | 最后一条触发缺口时 `state=completed/reason=required-events/verdict=gap_failed/审计 success`；无 `passed` 计数；墙钟 `Math.max(0,…)` 夹 0、未用 `hostMonotonic`、clock 标注不一致；终态后迟到回调只加 `lateEvents` 不同步结果；`unsubscribe` 异常被吞后 `cleaning:false` 报终态 | 终态前先判最终样本有效性与 `onGap`：`onGap=fail` 有缺口 → `failed/reason=gap_failed/verdict=gap_failed/审计 failed`；计数补 `passed=valid-abnormal`（`counts.passed` 与 `passed`）；时间优先事件 `hostMonotonic`，仅墙钟标 `host-observed`，墙钟回拨 `deltaMs:null/invalidReason=clock-rollback` 不夹 0；终态后迟到/重复进入 `lateAudit` 窗口（1000ms）并同步已发布结果计数，不改写样本/判定；`unsubscribe` 失败保留 `cleaning/cleanup/cleanupError`，审计记 `failed/state_unknown/experiment-cleanup-failed`，trace stop/close 同样保留释放错误 | R2 S9：最后一条缺口 onGap=fail 得 `failed/gap_failed/audit failed`，`passed=1`（valid1-abnormal0）；6 事件 5 间隔均值 1300、异常仅第 3 个、`passed=4`；墙钟回拨 invalid/不夹 0；`hostMonotonic` 实验 clock=host-monotonic；同帧迟到 2 条+重复 1 条结果同步计数不增样本；取消/超时保留样本、订阅释放；实验 unsubscribe 抛错保留 `cleaning:true/cleanupError` 且审计失败；trace 释放失败保留 cleanup；旧 HEAD 失败，新代码通过；变异 M3/M4 变红 | 迟到窗口为定义值 1000ms 的合成注入；真实取消/超时未重跑；真实源丢失/断开核算仍按原边界；experiment 的 capture 采集仍 `unsupported`，不借此绕过授权 |
| **S10 [P2]** 单会话 trace 数量与总历史内存无预算 | `maxTracesPerSession=2` 未执行，同会话 3 个不同流可同时启动；traces/plans/experiments 无全局数量/字节/TTL 淘汰；无活动定时器与历史字节分开计量 | 执行单会话活动 trace 上限 2（第三个 `busy/trace-limit`）；历史按 TTL（trace/experiment/plan 5 分钟）与条数（各 64）、全局字节 `maxHistoryBytes=1 MiB` 淘汰；只淘汰已终态历史，在途/活动不淘汰，活动 trace 超预算按环形语义覆盖最旧事件；`stats()` 分开报告 `traces/activeTimers/subscriptions/traceBytes/experimentBytes/planBytes/historyBytes/buffers`；close 后历史有界、dispose 清空实例历史与自有台账 | R2 S10：第三活动 trace 拒绝/停止一个后放行；2000 次 start/stop 后 `totalTraces<=64`、`historyBytes<=1MiB`、活动定时器 0、订阅 0；300 次 plan/expire 后 plans 与字节封顶；TTL 内可读、超 TTL `expired`；dispose 后统计归零；旧 HEAD 失败，新代码通过；变异 M5/M6 变红 | 在内存/离线隔离 Host 采样，未接真实设备 60 秒（见 S13 未验）；淘汰策略为条数/TTL/全局字节上限，未以真实 RSS 调参；断言通过 `stats()` 与 trace/experiment 行为验证 |
| **S11 [P2，A7 验收阻塞]** 窗口只能看短摘要，缺真实可展开/过期/证据引用 | `devices.state.recent.feedback` 仅 52ch 截断文本与 title，无 operationId 独立展示、无 snapshotId/evidenceRef/expired，`hostTime` 每次查询取 now；旧结果显得刚产生；UI 无法展开完整结果/标过期 | `feedbackFor` 产出结构化 `operationId/action/phase/coreState/restore/snapshotId/evidenceRef/observedAt/stale/expired/snapshotState/cleanup/error/captureStatus` 等；`observedAt/hostTime` 固定为操作真实完成时间（不随查询重取 now）；按快照存储裁决 `expired/snapshot-expired/snapshot-not-found` 与 `stale` 分离；`recentProjectionOf` 透传；`client-src/ui/device-status.js` 在既有摘要保留独立 operation id、真实观测时间、过期/失效标记、snapshotId/evidenceRef，并用原生 `<details>` 展开完整结果（点击/键盘可用）；不新增调试卡/面板/常驻轮询；`client.js` 重建 | R2 S11：服务反馈与 MCP capture 的 operationId/observedAt/snapshotId/restore/core/source 一致；查询时钟前进不改变 observedAt，>5s 仅 stale，快照 TTL 后 expired；后续操作更新 op 且旧 snapshot 仍可读；UI 测试长摘要展开全文含 operationId/snapshotId/observedAt/evidenceRef/restore，view.stale 不冒充证据过期；真实 Electron 窗口（隔离 Host+假 OpenOCD）16/16 检查通过：DOM 同源字段、真实点击展开、真实 Enter 键盘展开、折叠/展开截图；旧 HEAD 失败，新代码通过；变异 M7 变红 | 窗口证据为真实 Electron 但**假适配器、无真机**；真实 S3 的 A7 窗口基线仍为历史记录，未重跑；过期/淘汰/恢复失败/历史与当前由离线测试与 UI 渲染覆盖，未在真机 10 分钟 TTL 实测；不宣称最终 A7 真机验收 |
| **S12 [P2]** 12KB 统计通过但嵌套参数不可发现/校验 | `items/include` 只有 `type:array`，`trigger/collect/compare` 仅 `type:object/array`；experiment 示例漏必填 `generation` 与 `trigger.contains`；capabilities/docs 缺嵌套形状 | `host/mcp-face.js` 补 `items/include`（kind/core/names/address/length/depth/name/frame 的 properties/enum/min/max 与 required kind）、`filter.contains`、`trigger`（source/streamRef/contains/gapThresholdMs）、`collect`（kind 枚举）、`compare`（metric/op/threshold 枚举）与关键上下限；`toolArgumentProblem`/`argumentProblem` 递归校验嵌套并在主机动作/资源前拒绝；修正 experiment 示例含 `generation:1` 与 `trigger.contains`；`debug_session.capabilities.parameters` 与 `docs/MCP-TOOLS.md` 列全嵌套形状；压缩描述保住 12KB | R2 S12：断言嵌套 properties/required/enum/min/max 与示例字段；五工具合法/边界示例通过、22 条嵌套/类型错误全部在工具层拒绝；capabilities 形状与 schema 同源；`test/mcp-face.test.mjs + test/driver-contract.test.mjs` 45/45；旧 HEAD 失败，新代码通过；变异 M8 变红 | 预算 **12,286/12,288 B（余 2 B）**，未改 12,288 守卫、未删工具、未弱化校验；余量极小，任何新增字段需先压缩或提请 owner 决定；真实 /mcp HTTP 端到端由既有 mcp-face 测试与 A1 覆盖，本次未起生产 Host |
| **S13 [P2，证据阻塞]** 缺未启用/空闲/trace/实验/close+60s 资源模板；真实/注入分类过度 | 无 Host/工具树 RSS/CPU/句柄/监听/订阅/缓冲/丢失全状态模板；2A/2B 把替身注入与脚本检查数当真实/全矩阵证据 | 新增 `scripts/debug-five/resources-r2.mjs`（复用 `scripts/debug-d1/resource-3state.mjs`/`runtime-perf` 进程树采样口径）与隔离假 OpenOCD 夹具 Host；采样未启用、空闲、trace、实验、close 后 60 秒，记录 Host/工具树 RSS/CPU/句柄、Host 活动监听、服务订阅/定时器/缓冲/丢失；含带自有 bp/wp 的 close 离线清理证据；更新 `docs/MCP-TOOLS.md` 与本报告分类；旧阶段报告保留历史状态说明 | `deliverables/evidence/debug-five/rework-r2/resources.json` 五态完整（离线隔离 Host/假 OpenOCD）；close 自有 bp/wp 清理 `debugRegisterCleanup.ok:true`、`breakpointsRemoved:['bp-1']`、`watchpointsRemoved:['wp-1']`，`subscriptionsReleased:1`、experiment/trace cancelled/stopped；R2 S13 静态与资源断言；旧 HEAD 缺模板/脚本失败，新代码通过；close 清理另由 R1 离线失败/成功用例覆盖 | **未验**：真实 S3 60 秒资源模板、带残留 bp/wp 的真实硬件关闭清理、真实 Host 崩溃孤儿进程；`realHardwareClose60s.status=unverified`、`realS3ResidualBreakpoints=unknown`。离线样本不代表真机 60 秒内存/句柄结论；不宣称生产 Host 已运行 |

## 3. A1/A3/A5/A6/A7 的离线/窗口证据与分类纠错

| 项 | 本 R2 可安全离线核验 | 分类与保留边界 |
|---|---|---|
| **A1** | `tools/list` 17 工具（12 既有 + 5 独立 debug）、无第六个万能 debug、五工具独立动作、默认关闭时不构造适配器/进程；`mcp-face`/`driver-contract` 45/45 回归既有 12 工具名称/映射/schema 面 | **离线通过（保护守卫+接口面）**；既有 12 工具逐个功能完整回归仍有限，不等于逐个实机/全量功能回归 |
| **A3** | 历史快照读取零硬件请求、未采变量 `not_captured`、ELF 变量/任务本地解码 `verified:false`、过期 `expired`、未知 MMIO/读清零/越界拒绝在既有五工具/R1 测试复验 | **离线/历史基线**；真实 S3 A3 原始 JSON 保留为历史记录，本单元未重跑真机；真实 build-id/ELF 匹配仍未验 |
| **A5** | 合成 trace 事件：3 事件 limit=1 游标 1/2/3 无遗漏、空读保持位置、重复页、双读者独立、覆盖 gap、停止后回读、源丢失 unknown；历史 2B JSON 真实序列被用来复验 `1→3` 漏 seq2 反例并更正 | **离线通过 + 历史基线纠错**；2B 真实 3 个 RX ready/间隔 4998/5000ms 记录保留，**本单元未重跑真机**；原 2B“两个独立读者正确游标”表述已更正为真实 JSON 复现漏 seq2，修复只经离线/历史数据验证 |
| **A6** | 合成 6 事件 → 5 有效间隔、均值 1300ms、仅第 3 个 2500ms 异常、`passed=4`；最后事件缺口 onGap=fail 得 failed/gap_failed/审计失败；墙钟回拨 invalid；单调时钟优先；迟到/重复不改样本同步计数；取消/超时保留样本；释放失败保留 cleaning | **离线通过（合成）**；2B 真实 4 事件/3 间隔/均值 5001ms 无异常记录保留为历史基线，**真实取消/超时未重跑**；capture 采集仍 `unsupported` |
| **A7** | 真实 Electron 窗口 + 隔离 Host/假 OpenOCD：MCP/窗口 DOM/审计按 operationId、observedAt、snapshotId、core、restore、source 逐字段一致；真实鼠标点击与 Enter 键盘展开完整结果；长摘要/过期/stale/恢复失败/历史与当前由离线测试覆盖；折叠/展开截图保存 | **真实 Electron 窗口但假适配器、无真机**；真实 S3 A7 历史记录未重跑；窗口证据证明离线窗口交互与同源字段，不等同真机 A7 最终验收；真实 60 秒资源见 S13 未验 |

### 真实 / 注入 / 仅实现 / 未验分类纠错（对 2A/2B 报告的更正）

1. **2A 报告中的“陈旧 generation、读取失败仍恢复、重复 capture 幂等”是替身/可控注入，不是真机实测。** 对应脚本/测试使用假适配器或注入模式；本报告不把它们继续列为真实设备通过。
2. **2B “真实取消/超时”未单独重跑**（2B 报告本身已披露），本 R2 仍只离线注入复验；不得把离线测试当作真实设备取消/超时证据。
3. **2B “两个独立读者正确游标”表述错误，按 S5 更正：** 真实 2B JSON 的 `readB.nextCursor=2` 被回传后，`readC` 首条为 `seq=3`，实际漏掉 `seq=2`；原脚本只断言“大于第一条”导致 30/30 仍绿。R2 已改为 exclusive-after 语义并在离线/历史数据复验，但真实设备未重跑。
4. **69/30 是脚本布尔检查数量，不是 A1–A8 全矩阵，也不是 69/30 个独立设备行为。** 其中含 PnP/文件/hash/grant 文件/token/元数据/部分响应与即时清理；不能据此宣称所有验收场景通过。
5. **R2 的 S5/S6/S9–S13 及窗口/资源证据全部为离线/隔离/合成/假适配器**（窗口是真实 Electron 但假适配器）；真实 S3、真实 OpenOCD、真实 COM19、正式 F1 审批/撤销、真实 60 秒资源与真实硬件残留 bp/wp 清理保持 **未验/unknown**。
6. **R2 新报告/文档替代旧边界性表述时，旧阶段报告保留历史状态不予改写**；评审仍以 v2.0 原文与契约正文为准。

## 4. 测试、编码、变异、窗口与预算

- **定向离线测试**（`deliverables/evidence/debug-five/rework-r2/targeted-tests.txt`）：`test/debug-five-tools.test.mjs + test/debug-five-rework-r1.test.mjs + test/debug-five-rework-r2.test.mjs + test/debug-grants.test.mjs` = **54/54 通过**（既有五工具 18、R1 20、R2 14、grant 2）。
- **旧 HEAD 反例**（`old-head-counterexamples.txt`）：同一份 R2 套件在 `f3607da` 临时导出副本上 **14/14 失败**；S5/S6/S9/S10/S11/S12/S13 逐条有失败输出；新代码 **14/14 通过**。
- **全量 `npm test`**（`npm-test-full.txt` / `full-test-summary.txt`）：**1986 tests / 1969 pass / 7 fail / 10 skipped**；失败项为既有环境基线同名（原文见输出）。
- **编码**（`encoding.txt`）：`test/encoding.test.mjs` **6/6 通过**。
- **MCP 面**：`test/mcp-face.test.mjs + test/driver-contract.test.mjs` 45/45。
- **变异/负例**（`mutations.txt`）：未变异对照通过；8/8 变异逐条回退（S5 游标、S6 幂等缓存、S9 终态顺序/墙钟夹 0、S10 trace 限额/历史淘汰、S11 observedAt、S12 嵌套校验）均由 R2 测试变红，未变异对照通过；见 `run-mutations-r2.mjs`。
- **12KB 预算**（`budget.txt` / `budget.json`）：`tools=17 bytes=12286 limit=12288 margin=2 baseline=11791 delta=+495`；未改 12,288 守卫、未删工具、未弱化校验；如后续需再加 schema，须继续压缩描述或提请 owner 决定是否放宽字节。
- **窗口证据**（`window-r2.json`、`window-r2-collapsed.png`、`window-r2-expanded.png`）：真实 Electron 16/16 检查通过（假适配器/隔离 Host，点击与键盘展开均成功）。
- **资源证据**（`resources.json`）：五态离线采样 + close 自有 bp/wp 清理；真实硬件 60 秒标 unverified。
- 契约原文/契约文件哈希见 `contract-hashes.txt`，v2.0 原文仍为 `b53ea877…c6aca`。

## 5. 冻结提交与证据

- 分支：`yanen-bohoon/debug-product`；基线 HEAD `f3607da`。
- 代码/测试/文档/脚本/证据冻结提交：`b9cc5201a95c0daf9338fa6f023eb5fc30434726`；本报告随后单独提交为最终 HEAD（仅更新报告；实现/测试/证据冻结在上列提交，未 push、未合 main）。
- 证据目录：`deliverables/evidence/debug-five/rework-r2/`（见其中 `README.md` 文件清单与复跑命令）。
- 改动文件：`host/debug-tool-service.js`、`host/debug-tools-contract.js`、`host/debug-experiment-math.js`、`host/debug-event-source.js`、`host/mcp-face.js`、`host/actions.js`、`host/client-registry.js`、`host/device-actions.js`、`client-src/ui/device-status.js`、`client-src/lib/i18n.js`、`client.js`、`docs/MCP-TOOLS.md`、`test/debug-five-tools.test.mjs`、`test/debug-five-rework-r1.test.mjs`、`test/debug-five-rework-r2.test.mjs`（新增）、`scripts/debug-five/r2-fixture-host.mjs`、`scripts/debug-five/r2-host-harness.mjs`、`scripts/debug-five/resources-r2.mjs`、`scripts/debug-five/run-r2-window.mjs`、`deliverables/evidence/debug-five/rework-r2/*`、本报告。

## 6. 未验与下一步

- 真实 S3/OpenOCD：真实 trace 游标/取消/源丢失、真实 experiment 取消/超时/迟到、真实 A7 窗口、真实 60 秒资源模板、带残留 bp/wp 的真实硬件关闭清理均未在本单元实机重跑；`realHardwareClose60s=unverified`、`realS3ResidualBreakpoints=unknown`。
- 正式 F1 审批/撤销链仍未设计；开发 grant 配置/CLI 仍只作隔离验证，不是正式人机审批。
- 12KB 余量仅 2 B：任何新增 schema/描述先压缩；不私改预算。
- 本报告不宣称评审通过、不推动合入 main、不打包/安装/替换任何稳定版；待 Rune 原型与 Debug R2 齐备后统一向 item 122 提请复审。
