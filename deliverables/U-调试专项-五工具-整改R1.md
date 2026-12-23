# 明窗 Debug 五工具 整改 R1：连接授权/停止归属/复位失效/采集完整性/清理

2026-12-19 · 整改单元 R1 · 分支 `yanen-bohoon/debug-product` · 工作区 `debug-d0` · 基线 HEAD `4e9a049`

> 本单元只做 **S1、S2、S3、S4、S7、S8 + Standards 第 1 项（并发 close 清理竞争）** 的离线修复与离线验证；S5/S6/S9–S13 留给整改 R2。全部结论来自假 OpenOCD 子进程、合成数据与可控注入，未接真机、未跑真实 OpenOCD/COM19、未签发真实 grant、未启动生产 Host。**不宣称整体评审通过或最终交付/合入/打包**；R2 完成后需与 Rune 一起复审。

## 1. 结论摘要

- 六项整改与并发 close 均已落地到实现与离线回归测试；复核记录中的反例（`openWithoutGrant`、`race-probe`、`resetRun`、`hang-read`/`disconnect-on-read`、`maxBytes=4`、`Promise.all` 双 close、`dispose` 绕过清理）在旧 HEAD `4e9a049` 的同一套 R1 反例测试中 **20/20 失败**，在本整改代码上 **20/20 通过**。
- 既有 12KB 守卫未改动：`JSON.stringify(TOOLS)` 仍为 **12,214 / 12,288 B（余 74 B）**；本单元未新增/修改五工具 schema 字段，只更新了文档说明。
- 顺带修复 `host/debug-tool-service.js` 中原有的一处原始 NUL 字节（改为 `\u0000` 转义，运行时字符串语义不变），使编码守卫恢复通过。
- 所有改动仅在本地提交，**未 push、未合 main、未打包/安装**；`deliverables/evidence/debug-s3-demo-2/` 未跟踪 WIP 原样保留。

## 2. 逐项处理表

| 项 | 原反例（复核记录） | 修复 | 离线测试与失败→通过证据 | 保留边界 / 未验 |
|---|---|---|---|---|
| **S1 [P1]** 连接授权与物理探针选择 | `openWithoutGrant`：无 grant 仍 `ok:true`、`spawned:1`、连接期 `haltedDuringConnect:true`；`probeRef` 不参与物理探针选择；错设备直到连接后才拒绝 | `open` 在 spawn/连接/目标干预前要求覆盖 `action:"connect"`（兼容 `open`）且 `impact:"control"`（兼容 `connect`）/`all` 的有效 grant；`probeRef` 必须命中受控枚举中唯一候选、MAC 可无损确认、与 `deviceRef` 一致且目标不唯一时拒绝，并转化为适配器 `-c "adapter serial <MAC>"` 物理选择参数；适配器在启动日志确认 serial 一致才继续目标命令，假工具也对错误 serial 在 examination 前失败；grant 缺省/非法 impact 规范化不再抛异常 | `test/debug-five-rework-r1.test.mjs` S1 用例覆盖无 grant、只读 grant、错 deviceRef、错 probeRef、身份未验证、probeRef/目标歧义、错误物理探针、成功时 adapter args 含 `adapter serial <MAC>`；旧 HEAD 上该用例失败（返回 `ok:true` 且 `stop.reason=connect_halt`），新代码通过；变异 M1 变红 | 真实 S3 上 `adapter serial` 实际行为未验；默认 `serialport.list()` 枚举不能无损给出 MAC，生产默认组合会明确拒绝（`probe-identity-unverified`），需在实机/受控探针表单元补齐；本单元不声称多探针实机验收 |
| **S2 [P1]** capture 停止归属 | `race-probe`：外部断点抢先在 halt 前停止，适配器仍认作自有 halt，发 `reg` 并 `resume` 恢复外部现场；`live-read` 只比 `halted` 状态 | 适配器从 OpenOCD 日志增量维护停止台账（`Target halted`、`Reset cause`、拆分行的 `halted due to`），区分 `debug-request` 与 breakpoint/watchpoint/fault/reset/unknown；halt 后要求恰好新增 1 条 `debug-request` 停止、无 reset 且读回 halted 才认为自有；清理前复核同一 stop 序号/reset 计数与状态，任一变化或链路不可用都不 resume 并告警；原本已停（preexisting/manual）不接管不 resume；`live-read` 读前读后比对停止身份，期间重新停止返回 `stale_stop` | S2 用例覆盖 race-probe、precheck→halt 间外部停止、采集中 reset、采集中 fault、live-read 重停、手动已停 capture；旧 HEAD race-probe 返回 `restore.status=resumed`，新代码保持 `after:halted`、无 `cmd resume`、顶层告警；变异 M2 变红 | 停止原因依赖日志文本；真实 S3 的外部断点/故障/复位日志格式与竞态未实机注入验证；未知原因按保守外部/不归属处理；`live-read` 用停止台账身份比较，未声称所有 OpenOCD 版本日志一致 |
| **S3 [P1]** reset/固件变化换 runId | `resetRun`：`beforeRun=run-1`、`afterRun=run-1`，旧 run 的 capture 仍 `ok:true`；`experiment.start` 不复核 `plan.runId` | `reset` 成功（及 state/capture 等证据中出现可确认的固件指纹变化）时 `rotateRun`：旧 run 收尾、创建新 `runId` 与 `bootEpoch+1`、旧 `planned/armed` 计划标 `stale`、旧 run 进行中实验取消；capture/halt/resume/reset/step/断点/观察点/实时读接受并核对 `runId`，capture 预检与执行前锁内复核 run/stop；`experiment.start` 核对 `plan.runId` 与当前运行；旧 snapshot 仍可按 `snapshotId` 历史读，返回 `staleRun:true/currentRunId/historicalOnly` 但不作控制凭据 | S3 用例覆盖 reset 后旧 run capture/halt 拒绝、旧计划 stale、旧 snapshot 可读标旧 run、新 run capture 正常；另用桩适配器验证已证实固件变化在 state refresh 时换 runId；旧 HEAD 上失败（runId 不变、旧 capture 仍成功）；变异 M3 变红 | 适配器当前没有真实读取设备固件指纹的路径；`firmwareFingerprintOf` 仅在适配器/证据提供 firmware 字段时触发，已在桩适配器单测，真实固件变化需实机单元验证 |
| **S4 [P1]** 采集完整性/预算/恢复独立 | `hang-read`/`disconnect-on-read` 首项未读到却 `capture:complete`；`maxBytes:4` 请求 12B 寄存器仍 complete；`maxItems/maxBytes` 未实际执行 | 适配器独立输出 `captureStatus: not_started/partial/failed/complete`（按必需项成功数）与 `restore` 状态；服务暂停前按 `maxItems/maxBytes` 核对必需项，超限在 halt 前 `invalid_argument/capture-budget-exceeded` 拒绝；适配器实际执行 `maxItems/maxBytes`、剩余暂停预算与逐命令超时，超限记 missing/budgetExhausted 并只得到 partial/failed；读超时/取消/断连不盲 resume，链路不可用或恢复失败顶层 `restore_failed` 且 after unknown；`DebugSession.execute` 取消时保留适配器返回的恢复细节；snapshot 仅在 complete/partial 生成并标 captureStatus | S4 用例覆盖 `maxBytes=4`/`maxItems=2` 暂停前拒绝、12B 放行、适配器直测 `maxItems=1` 得 partial、hang-read、disconnect-on-read、显式取消、既有 `reg-error` 期望改为 partial（读取 ps 失败）；旧 HEAD hang-read 报 complete，新代码顶层 `restore_failed`、`capture:failed/partial`、无 resume、无 complete 快照；变异 M4 变红 | 真实设备读超时/取消/断连与 OpenOCD Tcl 链路行为未实机注入；适配器对在途命令取消/超时仍废弃整个 Tcl 链路，因此“标记未确认、不盲 resume”是诚实边界，不承诺恢复成功 |
| **S7 [P2]** grant 缺省 impact / 签发撤销边界 | 省略 impact 时 `normalizeGrant` 成功而 `evaluateGrant` 抛 `Cannot read properties of undefined (reading 'includes')`；CLI 默认 issue 会写出缺省字段；活动 Host 启动时只加载一次，CLI revoke 不即时生效 | `normalizeGrant` 要求显式合法 `impact`（`all` 或 `GRANT_IMPACTS`，新增 `connect`），缺省返回 `grant-impact-required`、非法返回 `grant-impact-invalid`；`evaluateGrant` 对畸形 impact 返回 `grant-impact-missing` 不再抛错，并保留项目/设备/动作/影响/范围/有效期逐项校验；CLI 缺省 `--impact` 绑定为 `all`；服务每次 `requireGrant`/计划 capture 授权前重新加载隔离根/环境 grant 表，故活动 Host 的 revoke 在下一次干预前生效；文档与脚本头明确开发 CLI 仅隔离验证、不是正式 F1 审批/撤销 | S7 单测覆盖缺省/非法 impact 明确拒绝、畸形 grant 不抛错、错项目/设备/动作/影响、`expiresAt` 相等仍有效/+1 过期；CLI 默认 issue→活动服务 open/capture 成功→CLI revoke→下一次 capture `permission_denied/grant-not-found` 且零硬件请求；旧 HEAD 全部失败；变异 M5 变红 | 仍是隔离根/环境配置；**不是正式 F1 人机审批链、审批记录或审计撤销**，正式 F1 审批另行设计；真实管理员/账户级授权未验 |
| **S8 + Standards 1 [P1/P2]** 并发 close 清理竞争 / dispose 绕过 | `Promise.all` 两次 close 均 `ok:true`，但一项 `debugRegisterCleanup.ok:false`（`command-in-flight`/`close`）、最终 unknown；Host `dispose` 直接 `record.session.close` 不清自有 bp/wp；移除读回失败/未核实被当成功 | 业务 `close` 入口同步置 `closing` 并停止新命令，共享同一清理 Promise：停止 trace/实验/计划→`cancelAndWait` 取消并等待在途采集/恢复→移除自有 bp/wp 且要求读回 `stillListed===false`（null/true/失败均记错误）→手动暂停策略→`session.close` shutdown；清理未核验不报成功，返回顶层 `state_unknown` + `cleanup.debugRegisterCleanup.ok:false` + `repair`（待修句柄/地址/错误）；重复 close 返回同一成功清理或同一失败结论；`dispose` 复用同一 `performClose` 并返回 `{ok,sessions,results,failed}`，失败保留修复引用 | S8 用例覆盖保留 bp/wp 的并发双 close（同一清理结论、`rbp/rwp` 与 `bp/wp` 读回核验均在 shutdown 之前）、采集中 close（新命令 `session-closing` 拒绝、取消等待恢复、不报 capture complete、无盲 resume）、`dispose` 移除核验先于 shutdown、`remove-fail`/`remove-still-listed` 的 close 与 dispose 顶层失败+repair、成功 close 后重复 close 幂等；旧 HEAD 并发/dispose/移除失败均失败；变异 M6/M7 变红 | 移除失败后仍在核验尝试完成后关闭自有进程并保留修复引用/句柄地址，不自动重连修复；在途命令被取消若导致 Tcl 链路废弃，close 会如实报清理失败并给 repair 而非成功；真实 S3 上带残留 bp/wp 的关闭与 60 秒资源模板（S13）未验证 |

## 3. 测试、编码、变异与预算

- **定向测试**（`deliverables/evidence/debug-five/rework-r1/targeted-tests.txt`）：`test/debug-five-tools.test.mjs + test/debug-five-rework-r1.test.mjs + test/debug-grants.test.mjs` = **40/40 通过**（既有五工具 18、R1 新增 20、grant 2）。
- **旧 HEAD 反例**（`old-head-counterexamples.txt`）：同一份 R1 套件在 `4e9a049` 临时副本上 **20/20 失败**；对应旧行为（无 grant 仍 open、race-probe resume、旧 run 可用、hang-read complete、并发 close 清理失败、dispose 绕过等）均有失败输出。
- **全量 `npm test`**（`npm-test-full.txt` / `full-test-summary.txt`）：**1972 tests / 1955 pass / 7 fail / 10 skipped**；7 红与既有基线同名（`ensure-electron` 4、`host-composition` 2、`intermittent-tools` 1）。相对基线 1952/1935/7/10，新增 20 条 R1 测试全部通过；同时原 `encoding` 因 `host/debug-tool-service.js` 历史原始 NUL 在本环境的失败已随之修复。
- **编码**（`encoding.txt`）：`test/encoding.test.mjs` **6/6 通过**（检查 tracked 文本 text+eol=lf、仓库 LF、源文件无 BOM/NUL/CRLF）。
- **变异/负例**（`mutations.txt`）：未变异对照通过；7 个修复点逐条回退均被 R1 测试变红（M1 S1 授权、M2 S2 归属、M3 S3 reset 轮换、M4 S4 预算预检、M5 S7 impact 必填、M6 S8 共享 close Promise、M7 S8 dispose 清理复用）。
- **12KB 预算**（`budget.txt` / `budget.json`）：`tools=17 bytes=12214 limit=12288 margin=74 baseline=11791 delta=+423`；`host/mcp-face.js` 未改，无需压缩余量。
- 契约原文/契约文件哈希见 `contract-hashes.txt`，v2.0 原文仍为 `b53ea877…c6aca`。

## 4. 真实 / 离线分类

| 范围 | 分类 | 说明 |
|---|---|---|
| S1–S8 全部新回归、旧 HEAD 反例、变异 | **离线** | 假 OpenOCD 原子进程 + 本机 `127.0.0.1` Tcl 帧；合成寄存器/内存/停止日志注入；不接真实探针、不打开 COM19、不运行真实 OpenOCD；grant 只写临时隔离目录并删除 |
| 既有 Phase 2A/2B 真机 JSON 证据 | **历史基线** | 未被本单元重跑或改写；不把旧 69/30 当成本次 R1 通过证据 |
| 真机 S3、真实 USB 枚举/多探针、真实固件 build-id、真实资源 60 秒模板 | **未验** | 本单元明确不做；需后续实机/资源单元在独立授权下验证 |

## 5. 未验与边界（后续单元）

- **R2 不在本单元**：S5 trace `nextCursor` 语义、S6 幂等/主体隔离、S9 实验终态/时钟/迟到/释放失败、S10 trace/实验保留预算、S11 UI 展开/过期、S12 MCP schema 嵌套校验/12KB、S13 真实资源 60 秒模板与分类纠错仍待整改；正式 F1 审批/撤销链另行设计。
- 真实 S3：`adapter serial` 选择物理探针、真实 OpenOCD 停止日志原因、真实读超时/断连/取消与恢复失败、real firmware 指纹读取、带残留 bp/wp 的真实关闭与资源回收均未实机验证。
- 旧的 `scripts/debug-five/run-s3-phase2a.mjs`/`run-s3-phase2b.mjs` 真机脚本仍按旧接口（`probeRef:"openocd"`、open 无 connect grant、旧 capture complete 断言）编写，本单元按要求未运行也未改真实脚本；后续实机单元需按新契约更新后再跑，不能引用本 R1 作为真机验收。
- 本报告不宣称评审通过、不推动合入 main、不打包/安装/替换任何稳定版。

## 6. 冻结提交与证据

- 代码/测试/文档/证据冻结提交：``c6780611a7df2276f30ebf84f9a1889d08c7138a``（`yanen-bohoon/debug-product`，基线 `4e9a049`）。
- 本报告随后单独提交为最终 HEAD（仅新增本报告；实现/测试/证据冻结在上列提交，未 push、未合 main）。
- 证据目录：`deliverables/evidence/debug-five/rework-r1/`（见其中 `README.md` 文件清单与复跑命令）。
- 改动文件：`host/debug-tool-service.js`、`host/debug-openocd-adapter.js`、`host/debug-grants.js`、`host/debug-session.js`、`scripts/debug-five/grant.mjs`、`docs/MCP-TOOLS.md`、`test/fixtures/debug-fake-openocd.mjs`、`test/debug-five-tools.test.mjs`、`test/debug-five-rework-r1.test.mjs`（新增）、`deliverables/design-input/` 三份评审记录（新增）、`deliverables/evidence/debug-five/rework-r1/*`、本报告。
