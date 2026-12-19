# A 正式替换前置验证返工 1 独立复核（item 118）

**🔴 暂不放行。** 冻结对象 6adbf8248bff1b9cdfd095e1beaf12c8898447ea，父 1de9112，devicebar-electron 起始干净。前两项台账阻塞已关闭。第三项的在途撤权和原六组命令通过，但新增清理权仍接受超出约定的影响集合。

## 阻塞　清理权没有严格限定为 control

docs/MCP-TOOLS.md:722–725 约定独立 cleanup、control。host/debug-approvals.js:51–65 只做通用签发校验，host/debug-tool-service.js:3220–3240 限定不同 ID、单动作，影响交给 host/debug-grants.js:130–135 判断。后者接受 all 或任意包含 control 的集合。host/debug-openocd-adapter.js:1557、1591–1592 据此放行状态核对与恢复。

仓库根执行 node deliverables/evidence/debug-preconditions/rereview-check.mjs，见同目录 rereview-extra.txt 的 exact、wildcard、mixed。每组单独隔离根，通过 root shell /rpc debug.approval 批准 test-A 和 clean，MCP 以 cleanupGrantRef=clean 采集。假探针执行 halt 后延迟回包，在此期间撤销 test-A，以撤销成功响应为界。三组 clean 均只有 cleanup 动作，分别给 [control]、[all]、[capture,control]。三组均获签且发出 C C U C，after=running、restore=resumed，审计 clean 使用各 1 次。C 表示 esp32s3.cpu0 curstate，U 表示 resume。

按本次最小范围要求，后两组应拒签或在使用时拒绝，撤权后零命令并保留现场。这里仍需显式签发 cleanup，未观察到普通授权冒充或额外采集。问题在于通用的影响包含规则无法落实专用授权的精确范围。建议签发和每次使用时均核归一化后的 actions 恰为 [cleanup]、impact 恰为 [control]，不改其他授权的通用语义。补两条负例并覆盖已落盘的宽授权。

## 三项复验

1. **加载失败冻结已关闭。** host/debug-tool-service.js:396–405、420–431、607–610、677、732、5641–5645。加载仅 ENOENT 视为空，其他读取或解析错误冻结。加载回写、登记、结果写入和退出共用一个持久化函数，未发现旁路。独立以 unknown 为种子，同一目录依次注入 EACCES、EIO，各发两个不同号 open 均拒绝，零启动，退出后逐字节一致。重排注册并显式 open 后重试原 retry-A 增量 0，operation-reconciliation-required。
2. **旧快照覆盖已关闭。** app/services.mjs:216 延迟加载。host/debug-tool-service.js:383–397、421、5641–5649 在 wx 成功后才加载，退出在持锁时尝试末次写入，然后清除所有权并删除锁。写失败不会使末次写入变成成功。竞争者 open 拒绝、启动和命令均 0，dispose 前后台账字节相同。先构造的输家在隔离命名管道 EADDRINUSE 后退出也未覆盖。额外预置孤锁，拒绝且锁内容不变。docs/MCP-TOOLS.md:726–727 已说明人工确认无存活 Host、核账后清锁，保留 JSON。R2 S6 先保存 running 镜像，取消、关闭、退出首实例后还原，再构造第二实例。专家临时脚本仅在原有适配上补首实例 dispose。两者保留同号拒绝及零硬件断言，专家 S6 requests=0。它们验证顺序重启，重叠实例由 race/contender 单测承担。
3. **撤销后停止采集通过，清理授权范围见阻塞。** host/debug-tool-service.js:3220–3246、3278–3280 传入实时检查，主授权失效后保持失效。host/debug-openocd-adapter.js:1210–1225、1305–1355、1377–1412、1442–1521、1557–1607 在状态、选核、暂停、逐项读取、恢复及读回边界复核。暂停归属需唯一新 debug-request 且无 reset，恢复前比较停止序号、重置计数、原因及 halted。额外 restop-during-read 在 reg ps 期间换停，撤销后只发 C，stop-ownership-lost，仍 halted。错项目、错设备、错影响、双动作、过期、清理权也撤销、普通 resume 均为零新增命令并提示 manual-intervention-required。普通 resume 对照只改变独立授权动作，证明不能代替 cleanup。

|撤销成功时点|无清理权|独立 cleanup/control|
|---|---|---|
|请求前，补充对照|0|0|
|预检 C 已发，暂停前|0|0|
|halt 已发，读取前|0|C C U C|
|reg pc 已发，恢复前|0|C U C|

后三行是三时点六组合，首行另两组。命令已由假探针执行、回包被延迟。两个 U 各有一次 clean 使用审计，未追加采集。无权的后两行分别返回 unknown、halted，均 preserved 且有人工提示。见 rereview-matrix.txt。

## 独立复跑与证据

Windows，Node 24。读 git diff 1de9112..6adbf82 及周边实现。以下命令在仓库根运行，证据均在 deliverables/evidence/debug-preconditions/。rereview-check.mjs 只改临时驱动的输入和观测方式，不变更产品模块，输出供对照，脚本退出 0 不表示宽授权符合契约。

~~~powershell
$d='deliverables/evidence/debug-preconditions'
foreach ($n in 'check','red','expert','encoding','rereview-check') { node "$d/$n.mjs" }
node --test --test-concurrency=2 test/debug-five-tools.test.mjs test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs test/host-audit.test.mjs test/client-identity.test.mjs test/device-shell-entry.test.mjs test/debug-openocd-service.test.mjs
node --test test/architecture.test.mjs test/architecture-guard-mutations.test.mjs
~~~

- rereview-red.txt 显示三次内存变异的子进程均因目标断言失败退出 1。去读错冻结、绕过锁提前加载分别令 702 B 变 21 B。关闭主权实时复核后 halt-none 新发 C、reg pc、C、U、C，采集误成功。未见无关启动失败冒充红证。
- rereview-results.txt 记录定向 116 过、0 失败、1 跳过（Windows 不支持 POSIX 0600 语义），架构含变异 62/62，专家 2+1 全过。额外直接序列化 TOOLS，17 工具 12,286 / 12,288 B。host/mcp-face.js:391–408 缩短说明并增加可选 cleanupGrantRef，未新增工具或窗口调用。编码 6/6，临时在分批汇总处比对 git ls-files -z 顺序和键覆盖，36 × 80 + 75 = 2,955，Map 同数，无遗漏，范围为冻结提交。
- 未验真实强杀断电、整个主进程启动竞争、任意多进程一致性、真实硬件时序和窗口审批交互。未自动抢锁，未接设备、真实 OpenOCD、串口或 SSH。未跑全仓、安装、打包、推送或合并。仅提交报告与复核证据。
