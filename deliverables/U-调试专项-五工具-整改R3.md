# 明窗 Debug 五工具 整改 R3：S2 拆分停止原因 + S6 未确认台账保留

2026-12-19 · 整改单元 R3 · 分支 `yanen-bohoon/debug-product` · 工作区 `debug-d0` · 基线 HEAD `82a9a373a11246b6c806ccd40dee2da62d55acde`

> 本单元只做专家复审 item 125 指出的 **S2/A4、S6/A4** 两项 P1 阻塞的离线整改与定向复验。全部结论来自假
> OpenOCD 子进程、本机 `127.0.0.1` Tcl 端口、合成停止日志/隔离 HOME；**未接设备/COM19、未跑真实 OpenOCD、
> 未签发真实 grant、未启动生产 Host、未做性能实验**。不 push、不合 main、不打包/安装；未触碰 `rune-recon`。
> 本报告不宣称评审通过或最终交付；F1 审批/正式替换仍按既有阻塞另行处理。

## 1. 结论摘要

- **S2/A4 已修**：明确外部停止原因（breakpoint/watchpoint/fault/reset）优先于 `debug_reason=00000000`
  默认值；拆分/跨行/跨分块/乱序停止日志按同一停止事件关联；原因冲突、缺失或归属不确定时不认领停止、
  不发 `reg`/`resume`、保留现场并顶层告警。专家 `split.test.mjs` 在旧 HEAD 失败（capture `ok:true`、
  `ownership:owned`、`restore:resumed`、日志有 `cmd resume`），新代码通过（`state_unknown`、
  `ownership:external`、`restore:preserved`、无 `cmd resume`）。
- **S6/A4 已修**：持久台账只在“确定完成且无未决副作用”时移除；`restore_failed`、`after:unknown`、
  `restore:unverified`、`partial`、超时、取消、断连、异常和进程退出时仍在途的项保留
  `state: unknown|partial` 与可复查 `outcome/code/reason/reference`。重启同号重试先对账，返回
  `state_unknown` + `operation-reconciliation-required`，不新增硬件请求。专家 `review.test.mjs` 的
  S6 反例旧 HEAD 失败（ledger `entries:[]`、新服务同号重试 `ok:true`、适配器新增 2 次请求），新代码通过
  （ledger 保留 `unknown/restore_failed`，第二次 `state_unknown` 且 requests=0）。
- **台账落盘/读取失败不再静默**：登记阶段写失败直接拒绝（`request-ledger-persist-failed`，
  `executed:false`，明确未登记/未执行）；执行后清理写失败保留保守 `unknown` 标记并把
  `ledgerPersistError` 附在结果上；台账损坏/不可读返回 `request-ledger-unreadable` 并 fail-closed，
  不把损坏台账当空台账继续操作。
- 旧 HEAD → 新代码：专家夹具 2 项失败 → 3/3 通过；R3 新增 20 条离线回归通过；R1/R2 既有定向回归
  （五工具 18、R1 20、R2 14、grant 2）全部保持通过，定向合计 **74/74**。
- 12KB 守卫未改：`JSON.stringify(TOOLS)` = **12,286 / 12,288 B（余 2 B）**；本单元未改工具 schema。
- **S1/A2 正式替换阻塞未变**：默认生产组合仍缺受控探针枚举/身份路径，正式 F1 审批/撤销与真实清理
  仍未闭环；本单元**未降低任何拒绝条件**、未绕过默认探针身份校验、未接设备。

## 2. 复现与夹具适配

专家原始输入：`deliverables/design-input/rereview-125/`（`review.md`、`review.test.mjs`、`split.test.mjs`、
`split-stop-fixture.mjs`、`budget.mjs`）。

- 旧 HEAD 复现：在未修改的 `82a9a37` 工作树上运行专家夹具。
  - `review.test.mjs`：S10 `maxRetainedExperiments+1` 边界通过（accepted=64）；S6 重启未知对账失败
    （`REVIEW_UNKNOWN_RESTART`：`first restore_failed/after unknown`、`ledger.entries=[]`、
    `second.ok=true`、`requests=2`）。
  - `split.test.mjs`：S2 拆分日志失败（`REVIEW_SPLIT_STOP`：`ok:true`、`ownership:owned`、
    `restore.status:resumed`、`resume:true`，日志存在 `cmd resume`）。
- 新代码复验：`review.test.mjs` 2/2 通过（S6 第二次 `state_unknown`、
  `reason:operation-reconciliation-required`、`requests:0`）；`split.test.mjs` 1/1 通过
  （`ownership:external`、`restore:preserved`、`resume:false`）。
- 适配差异（断言与行为不变）：运行副本在 `deliverables/evidence/debug-five/rework-r3/adapted/`，只把
  `file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/` 前缀替换为本工作区 WSL 路径，
  并把 `split.test.mjs` 的 `FIXTURE` 从专家 TEMP 路径改为 `deliverables/design-input/rereview-125/split-stop-fixture.mjs`。
  专家 `budget.mjs` 原件无文件末尾换行，提交副本补一个 LF 以通过编码守卫（脚本输出/行为不变）。

## 3. S2/A4 逐项处理

| 项 | 原反例（item 125） | 修复 | 测试与失败→通过 | 保留边界 |
|---|---|---|---|---|
| **S2 停止原因优先级** | `host/debug-openocd-adapter.js:319` 把 `debug_reason=00000000` 当 debug-request；:326–328 当前停止行原因优先，覆盖 :340–345 保存的明确外部原因。拆分日志下 capture 返回 `ok:true/ownership:owned/restore:resumed` 并 `resume` 外部断点现场。 | 停止台账改为“原因证据”模型：分别提取明确原因（`watchpoint/breakpoint/fault/reset/debug-request`）和通用默认值（`debug_reason=00000000`）；明确原因优先，默认值只在没有明确原因时作为 provisional debug-request。原因行与停止行可跨行/跨分块/跨 stdout-stderr/乱序到达：原因先到进入 pending，停止行先到且原因为 provisional 时由紧随其后的原因行回填同一停止事件；多个原因冲突/原因缺失/无法归类 → `conflict/unknown`，不认领。 | 专家 `split.test.mjs` 旧 HEAD 失败 → 新代码通过；R3 10 个模式（单行外部+默认值、拆分、乱序、watchpoint、fault、reset、冲突、缺失、跨分块、stdout/stderr）全部：`stop-ownership-unconfirmed`、`ownership:external|unconfirmed`、`after:halted`、`restore:preserved`、顶层 `warning`、无 `cmd reg`/`cmd resume`、state 仍 halted；R1 既有 6 条 S2 用例（race-probe、precheck、reset/fault during capture、live-read restop、pre-existing halt）通过。变异 M1（恢复默认值覆盖明确原因）令 18 条 R3 用例变红；M2（冲突取第一个原因）令 2 条变红。 | 仍为合成日志行为；不同 OpenOCD 版本的真实停止日志格式/竞态未实机验证。原因缺失或冲突时选择保守不认领（可能减少自动恢复机会，但不会 resume 非本次停止）。未接设备。 |
| **S2 清理/实时读身份** | 清理前只比较 stop seq/reset 计数；实时读只比较 halted 状态与 seq。若停止原因被后续日志改写为外部/冲突，仍可能按本次停止恢复。 | 清理前复核同时比较 `last.reason`；原因被改写为外部/冲突时按 `stop-ownership-lost` 处理，不 resume。实时读前后同样比较停止原因，变化返回 `stale_stop`。 | R1 reset/fault during capture、live-read restop 用例保持通过；R3 外部/冲突/缺失用例断言无 resume；变异 M1 相关用例变红。 | 真实日志晚到/乱序窗口仍以日志行为准；本单元未接真机注入。 |

## 4. S6/A4 逐项处理

| 项 | 原反例（item 125） | 修复 | 测试与失败→通过 | 保留边界 |
|---|---|---|---|---|
| **S6 未确认结果保留** | `host/debug-tool-service.js:457–469` 在异常或任何返回后无条件删除持久台账，包括 `restore_failed/after:unknown`；专家复现：hang-read capture 返回 `restore_failed`、`restore:unverified`、`after:unknown`，`debug-request-ledger.json.entries=[]`；同 HOME 新服务同号重试 `ok:true`、适配器新增 2 次请求。 | 新增 `ledgerOutcomeOf` 按执行确定性分类：成功且无未决标记、或执行前确定拒绝（`executed:false` 且无不确定原因）才删除；`restore_failed`、`after:unknown`、`restore:unverified`、`partial`、超时、取消、断连、异常、`stop-ownership-*` 等保留。保留项写入 `state: unknown|partial` 与 `outcome/code/reason/reference/restore/after/captureStatus/warning`；`dispose` 只把仍在途项降级为 unknown，不删除未决项。 | 专家 `review.test.mjs` S6 旧 HEAD 失败 → 新代码通过（ledger 保留 `state:unknown/outcome:restore_failed`，同号重试 `operation-reconciliation-required`、requests=0）。R3 10 条 S6 用例：restore_failed 干净重启、read/restore 超时、断连、halt 超时、调用方取消、适配器异常、落盘失败、正常完成清理、损坏台账 fail-closed；全部通过并断言重启重试不增加适配器请求。变异 M3（恢复无条件删除未知项）14 条变红；M6（dispose 删除未决项）14 条变红。 | 真实 Host 崩溃/断电/多进程并发未注入；隔离 HOME 的本地文件语义不等于产品级持久幂等存储。 |
| **S6 重启对账** | 在途项重启后已要求对账，但“已返回 unknown/partial”的项被删掉，重启同号会重放。 | 加载台账时保留 `unknown/partial` 标记与复查字段；同主体+项目+目标+`requestId` 且参数摘要一致时，返回 `state_unknown` + `details.reason:operation-reconciliation-required`（含 `previousState/outcome/recordedCode/recordedReason/reference`），在任何适配器请求前拒绝；同号异参仍 `request_conflict`；不同请求号正常执行。 | 专家 S6 通过；R3 restore_failed/clean-restart、三种超时/断连、halt timeout、cancel、exception 用例均验证第二次调用适配器计数不变；R2 既有 S6 在途重启对账、主体隔离、trace/experiment 同号重试用例保持通过。变异 M5（忽略重启台账）14 条变红。 | 已确认完成的结果只在本进程 `requestCache`；重启后同号不会返回旧结果，要求使用新请求号（与 R2 口径一致）。正式产品是否需要持久化已完成结果另行设计。 |
| **S6 落盘/读取失败** | `persistRequestLedger` 的异常被空 catch 吞掉，未持久化仍按已登记执行；台账读取失败按空台账。 | 写失败在登记阶段 fail-closed：回滚内存缓存与台账条目，返回 `state_unknown` + `details.reason:request-ledger-persist-failed`（`executed:false`、`isolated:true`、`ledger`、`persistError`），不创建适配器/不发硬件请求。执行后清理写失败保留保守 unknown 标记并在结果附 `ledgerPersistError`。读取/JSON/形状失败设 `ledgerLoadError`，后续有副作用动作返回 `request-ledger-unreadable`；`stats()` 暴露两个错误。 | R3 落盘失败用例：台账路径被目录占用时 open 被拒绝、`created.length=0`、`ledgerEntries=0`；移除故障后同请求号可正常执行。损坏台账用例同样 `created.length=0`、`request-ledger-unreadable`。 | 这是隔离根本地文件的拒绝/隔离语义，**不是正式 F1 审批/撤销或产品级持久存储**；正式闭环需另定多进程锁、崩溃一致性、保留/人工对账流程。R3 不接设备、不验真实副作用。 |

## 5. S1 与正式替换边界（本单元不修复）

- item 125 阻塞 3 仍是交付阻塞：`app/services.mjs:222–229` 默认生产组合未注入 `enumerateProbes`；
  默认 `host/debug-tool-service.js` 仅 `serialport.list`，无法无损证明 MAC 时按既有规则拒绝
  （`probe-identity-unverified` 等）。授权先于 adapter/spawn 的保守封堵保留，但这不等于生产探针身份路径闭环。
- 本单元**未降低 S1 拒绝条件**、未绕过默认探针身份校验、未尝试“注入枚举器即生产通过”、未接设备。
  正式 F1 审批/撤销、受控探针枚举/预绑定、真实目标选择与错误身份零干预、真实清理，仍列正式替换阻塞，
  交后续独立授权单元；多探针 `adapter serial` 实效与旧真机脚本接口更新仍未验。

## 6. 保留的 R1/R2 整改与无关行为

- R1/R2 已核实离线整改（S3/S4/S5/S7/S8/S9/S10/S11/S12/S13 等）未改动行为；R1 20 条、R2 14 条定向用例
  在新代码上全部通过。R1/五工具测试的 HOME 改为每次运行/每个 harness 独立临时目录：这是未确认台账
  现在跨重启保留后必要的测试隔离，不改变产品行为或断言。
- 未改工具 schema、未改 12,288 守卫；12KB 预算仍为 12,286 B（余 2 B）。
- 未改 grant/F1/真实设备脚本；`deliverables/evidence/debug-s3-demo-2/` 未跟踪 WIP 原样保留；Rune 线未触碰。

## 7. 测试、编码、变异与预算

- **专家夹具**：旧 HEAD `review.test.mjs` 1 通过（S10）/1 失败（S6）、`split.test.mjs` 1 失败（S2）；
  新代码 `review.test.mjs` 2/2、`split.test.mjs` 1/1 通过。
- **定向回归**（`targeted-tests.txt`）：五工具 18 + R1 20 + R2 14 + R3 20 + grant 2 = **74/74 通过**。
- **全量 `npm test`**（`npm-test-full.txt`）：**2006 tests / 1989 pass / 7 fail / 10 skipped**；7 红与既有基线同名
  （`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1），无 R3 新增失败。WSL 下不传 worktree
  git env 时，`test/encoding.test.mjs` 的 3 条 git 检查会因 `.git` 指向 Windows gitdir 而退出 128，该原始运行
  保留在 `npm-test-full-wsl-git-env-missing.txt`（2006/1986/10）；另一次重载运行出现 4 条与本单元无关的时序
  波动（2 条 D4 启动超时、1 条 LineAssembler 绝对耗时、1 条 log-viewer 异步 settle），保留在
  `npm-test-full-load-variance.txt`（2006/1985/11），稳定全量重跑恢复 7 红同名。
- **编码**（`encoding.txt`）：`test/encoding.test.mjs` **6/6 通过**。WSL 下未显式传 worktree git env 时，
  `git ls-files/check-attr` 因 Windows gitdir 解析失败退出 128，导致额外 3 条 encoding 红；原始输出保留在
  `npm-test-full-wsl-git-env-missing.txt`，分类为环境问题，不是仓库文本行尾问题。
- **变异/负例**（`mutations.json` + `run-mutations-r3.mjs`）：未变异对照通过；6/6 回退均变红：
  M1 恢复 `debug_reason=00000000` 覆盖明确原因（18 条红）、M2 冲突取首因（2 条红）、M3 恢复删除未知台账
  （14 条红）、M4 吞掉落盘失败（2 条红）、M5 忽略重启台账（14 条红）、M6 dispose 删除未决台账（14 条红）。
- **12KB**（`budget.txt` / `budget.json`）：`tools=17 bytes=12286 limit=12288 margin=2 baseline=11791 delta=+495`；
  未改 schema/守卫。
- 契约原文哈希未变（`contract-hashes.txt`：v2.0 `b53ea877…c6aca`）。

## 8. 冻结提交与证据

- 实现/测试/文档/设计输入/初始证据提交：`4f74a5b6f287343436d63961f22e7c59018ce5f4`（`yanen-bohoon/debug-product`，
  基线 `82a9a37`）。本报告与最终证据随后单独提交为最终 HEAD（提交哈希见交付汇报）。
- 证据目录：`deliverables/evidence/debug-five/rework-r3/`（文件清单与复跑命令见其中 `README.md`）。
- 改动文件：`host/debug-openocd-adapter.js`、`host/debug-tool-service.js`、`docs/MCP-TOOLS.md`、
  `test/fixtures/debug-fake-openocd.mjs`、`test/debug-five-rework-r3.test.mjs`（新增）、
  `test/debug-five-rework-r1.test.mjs`（仅 HOME 隔离）、`test/debug-five-tools.test.mjs`（仅 HOME 隔离）、
  `deliverables/design-input/rereview-125/*`（专家输入）、`deliverables/evidence/debug-five/rework-r3/*`、本报告。

## 9. 未验与边界

- **真实 S3/OpenOCD**：真实停止日志格式/乱序/竞态、真实读超时/取消/断连、真实崩溃/断电后的台账一致性、
  真实硬件副作用与恢复均未实机验证；本单元不接设备、不跑真实 OpenOCD、不启动生产 Host。
- 正式 F1 审批/审计撤销、受控探针枚举/身份、真实清理与 60 秒资源仍为正式替换阻塞；S1 默认生产组合
  不能据此宣布可用。
- 12KB 余量仅 2 B：后续若新增 schema/描述必须先压缩或提请 owner；本单元未私改守卫。
- 本报告不宣称评审通过、不推动合入 main、不打包/安装/替换任何稳定版；S2/S6 修复与证据送回复核
  （item 125）由汇总方统一处理，Rune 线未触碰。
