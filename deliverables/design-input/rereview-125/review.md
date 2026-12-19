# Debug 五工具精简只读复审

范围：4e9a049..82a9a373a11246b6c806ccd40dee2da62d55acde（实际 HEAD 一致，4 commits）。依据原 v2.0、design-input 联合评审、R1/R2 及其已有证据。结论：部分离线整改成立，但 S2/S6 尚有可复现阻塞，不能整体离线验收或正式替换。

## 阻塞与复验

1. **[P1，S2/A4] 拆分停止日志仍可恢复外部断点现场。** host/debug-openocd-adapter.js:319 将 debug_reason=00000000 视作 debug-request；:326–328 优先采用当前停止行的该结果，覆盖 :340–345 保存的明确外部原因。TEMP 假工具只把原 race-probe 单行改为两行 `halted due to breakpoint` → `Target halted, PC=..., debug_reason=00000000`，其余竞态不变：capture 返回 ok:true、ownership:owned、restore.status:resumed，日志存在 cmd resume。仅为合成日志反例，不声称真机发生过。要求明确 breakpoint/watchpoint/fault/reset 原因优先；冲突或关联不确定不得认领停止；复验单行/拆分/冲突原因及日志分块，断言不发 reg/resume，并保留现场和告警。

2. **[P1，S6/A4] 已返回 unknown 的副作用仍会在重启后重放。** host/debug-tool-service.js:457–469 在异常或任何返回结果后无条件删除持久台账，包括 restore_failed/after:unknown。复现：假工具 hang-read capture 返回 restore_failed、restore:unverified、after:unknown，debug-request-ledger.json.entries=[]；同 HOME 新服务实例（沿既有 R2 模拟重启方式）open 后用同主体/目标/代次/请求号重试，返回 ok:true，适配器新增 2 次请求，而非 operation-reconciliation-required。既有 test/debug-five-rework-r2.test.mjs:324 只覆盖仍在途重启，未覆盖已返回但结果未知。要求按执行确定性保留未知/部分未确认项，异常分支同样处理；复验读超时、取消、断连、恢复失败返回后重启，同号不得再次干预。落盘失败目前 :329 也被吞，正式闭环需明确拒绝/隔离语义。

3. **[交付阻塞，S1/A2] 默认生产组合尚缺可用的受控探针身份路径。** app/services.mjs:222–229 未注入 enumerateProbes；默认 host/debug-tool-service.js:1000–1015 仅 serialport.list，:1134 在无法证明 MAC 时拒绝。授权已在 :1311–1321 先于 adapter/spawn 校验，:1385 将 serial 传入真实适配器，误连风险得到保守封堵；但 R1 自承默认组合无法确认身份，多探针 adapter serial 实效未验，旧真机脚本仍用旧 open/probe 接口。不得将注入枚举器的通过认作当前生产正常路径通过。后续独立授权单元需补受控枚举/预绑定，再验实际目标选择、错误身份零干预；本次禁止接设备，未做上述实测。

## S1–S13 精简核对

| 项 | 复审结论及定位 |
|---|---|
| S1 | 安全拒绝与 connect grant/serial 参数已实现；生产可用路径及真选择未闭环，见阻塞3。 |
| S2 | 原单行 race/reset/fault/live-stop 反例已覆盖；拆分原因优先级仍失败，见阻塞1。 |
| S3 | 成功 reset 换 run/旧计划 stale、历史只读已实现：service:3258、4407；真实固件指纹路径仍未提供。 |
| S4 | 必需项预算暂停前拒绝、采集/恢复独立成立：service:2824；adapter:1454、1471。超时/断连未知不承诺恢复成功。 |
| S5 | exclusive-after/空读保持/重复页已修：service:3718；历史真机漏 seq2 已如实纠错。 |
| S6 | 主体隔离、trace/experiment 幂等及在途重启已有；已返回未知重启重放未修，见阻塞2。 |
| S7 | impact 显式校验与动态重载撤销已修：grants:45、132；service:213、1192。仅开发配置闭环，正式 F1 审批/审计撤销仍无。 |
| S8/Standards1 | 共享整个 close、取消等待、bp/wp 核验、dispose 复用成立：service:1804、1845、1891、1913、4777；失败留 repair，不认成功。 |
| S9 | 最后缺口失败、passed、单调时间/回拨无效、迟到及释放失败可见已修：service:3999、4060；math:46、73。 |
| S10 | trace=2、终态 TTL/条数及计量字节淘汰成立：service:748、3763。独立离线边界 maxRetainedExperiments+1 检查仅接纳64个；未发现突破64（不是性能实验）。该字节口径不等同进程 RSS 硬上限。 |
| S11 | 固定 observedAt、快照过期/淘汰、details 展开已实现：service:4615、4621；UI:144、204。已有 Electron 16/16 证据为真实窗口+假适配器。 |
| S12 | 嵌套 schema/递归校验已有；独立重新序列化17工具=12286/12288 B，余2 B，未改守卫。 |
| S13 | 已有五态离线资源模板和假 bp/wp close 核验；resources.json:3012 明确真实 close+60s unverified、残留硬件断点 unknown。正式证据阻塞仍保留。 |

## A1–A8 与验收边界

A1：离线接口/禁用守卫成立，既有12工具逐功能完整可用未获本次证明（已有全量摘要仍7红）。A2：离线拒绝成立，生产探针绑定/实际选择未验。A3：离线快照、历史零硬件、越界/过期拒绝成立；真实 ELF 匹配仍未验。A4：S2/S6 阻塞，不能通过。A5：离线游标/覆盖/双读者成立；新代码真实事件未重跑。A6：合成数学/缺口/取消/迟到成立；真机取消/超时未重跑，capture collect 仍 unsupported。A7：离线窗口字段与展开/过期证据成立；真机窗口、真实残留 bp/wp/串口恢复/60秒资源仍未验。A8：现有离线拒绝子集可认可，正式授权链未闭环，不扩为全部验收通过。

复用证据：R1 40/40、R2 54/54、旧HEAD反例及变异；均为提交内历史离线结果，本次未重新运行。R2 全量1986/1969/7/10只作已有摘要，不独立保证7红均为环境基线。原 v2.0 SHA256 复核仍 b53ea877…c6aca。旧2A/2B真机记录只作历史基线，69/30是脚本检查数，不能覆盖新连接/恢复协议。

本次新增仅TEMP下3个隔离行为检查：实验64条边界通过，S6重启未知对账失败，S2拆分日志失败；未新增性能实验、未全量复跑、未启动生产Host/真实OpenOCD、未签发真实授权、未接设备/真实数据/私钥。测试复用仓库假子进程和合成grant对象，只写TEMP；仓库零修改，前后 status 均仅旧未跟踪 deliverables/evidence/debug-s3-demo-2/，未读取/修改该目录。

可复现文件（TEMP，同目录）：review.test.mjs（S10/S6）、split.test.mjs（S2）、split-stop-fixture.mjs。命令：node --test --test-isolation=none <对应绝对路径>。两失败断言刻意表达应禁止重放/禁止恢复外部停止的要求。

离线验收须先修并定向复验上述S2/S6，其余已核整改可保留认可。正式替换另需生产绑定可达、正式F1审批撤销、独立授权真机新入口及故障/清理矩阵、真实60秒资源和旧工具剩余回归；本报告不授权任何设备、合并、安装或发布，Rune线未触碰。