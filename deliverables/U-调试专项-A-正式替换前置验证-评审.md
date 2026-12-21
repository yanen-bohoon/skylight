# A 正式替换前置验证独立评审（item 118）

**🔴 暂不放行。** 评审对象为 devicebar-electron 的 d7f89a9befb988dcb63189d136311d234cd186e0，父提交 7242901。开始时工作区干净。原注册重排反例已修复，但两种台账丢失均能再次触发 10 条命令，另有在途撤权失效。以下均为 Windows、Node v24.15.0 隔离复现。

## 阻塞 1　读取失败后退出会抹掉未决记录

host/debug-tool-service.js:398–416、449–451、5576–5591。加载失败只设 ledgerLoadError 并返回，空 Map 在 dispose 时仍无条件覆盖原文件。

复现基于 deliverables/evidence/debug-preconditions/check.mjs 的临时副本，沿用独立进程、共用临时 SKYLIGHT_HOME、真实服务和回环 RPC/MCP。只在导入服务前替换 node:fs 对应方法并 syncBuiltinESMExports，按文件名限定故障。四个进程均正常退出。

1. 正常 capture 使用 retry-A，假探针记录 resume 后，令 debug-request-ledger.json 的 renameSync 持续抛错至退出。磁盘仍为 running。
2. 取消故障，先注册 other 再注册 project-a，显式 open 后重试 retry-A。命令增量 0，台账变为 unknown。单独的结果写失败可防重放。
3. 下次启动仅令该文件 readFileSync 抛 EIO，写入正常。open 返回 request-ledger-unreadable，命令 0。正常 dispose 后原文件变成 {"v":1,"entries":[]}。
4. 再正常重排重启，显式 open 后原号重试成功，增量 **10**，含 halt、reg pc、resume。

最小修复是在加载失败时冻结该实例所有台账写入，包括退出路径。仅明确 ENOENT 才按空账启动，避免 existsSync 把不可访问当成不存在。加跨两次重启的故障测试，断言原字节不变且重试命令为零。

## 阻塞 2　尚未拿到单实例锁的服务可回写旧快照

app/main.mjs:656–657、723–725、754–757、801、889–909，app/services.mjs:240，host/debug-tool-service.js:377–383、449–450、5591、5595。生产 main 以成功的 acquire 占位，实际互斥由稍后的管道 bind 决定。此时服务已加载并可改写台账。竞争失败也走 closeShared → dispose。临时文件改名不能防止旧快照覆盖新记录。

用两个进程确定性安排服务生命周期，未实际争抢 Electron 管道。先在空隔离根构造 createHostServices 保留引用，暂不退出。子进程运行 check 的 unknown 阶段至正常退出，磁盘 retry-A 为 unknown，条数 1。此时先前实例不执行任何调试，单独 await services.dispose()，条数变 0。再起 reordered 子进程，显式 open 后同号增量 **10**。生产中已有 Host 执行操作期间另一个实例启动并输掉 bind 即存在这个写入窗口。

最小修复是先取得覆盖同一 SKYLIGHT_HOME 的独占权再加载、改写台账，持有至最后一次落盘完成。未持锁实例不能在构造或退出时写盘。加双实例交错测试，覆盖输掉 bind 和退出。

## 阻塞 3　在途撤销后仍暂停、读取和恢复

host/debug-tool-service.js:3132–3141、3196–3202、3221–3246 仅在 capture 入口验权，异步预检后只复核会话与现场。host/debug-openocd-adapter.js:1336、1433、1568 分别下发 halt、寄存器读和 resume，未检查撤销，也未单独核清理权。host/debug-approvals.js:43–49 已删除授权并写审计，下一条目标命令仍可发出。

仓内未找到 C 方案原文。按暂停前、暂停后读取前、读取后恢复前三个边界验证，另补请求前对照。正式 /rpc debug.approval 由 root shell 签发 test-A（connect、capture）。有独立权组另签同项目同设备 clean（resume、control），保留至结束。接口没有独立清理引用字段，此处用单独的恢复授权模拟，不能证明 C 的专门清理语义已实现。每格独立目录。临时假探针在 executeCommand 后对 curstate、halt、reg pc 延迟回包 70 ms，见指定命令日志后立即通过 /rpc 撤销 test-A，等成功响应再标记分界，核对 host-audit.json。未改产品逻辑。

去掉 open 的 targets，六次均为同一串 10 条命令。T 表示 targets，S 表示 targets esp32s3.cpu0，C 表示 esp32s3.cpu0 curstate，H 表示 halt，R 表示 reg pc，U 表示 resume。表内为撤销成功后的新增命令。

|撤销位置|无独立权|有独立权|
|---|---|---|
|T C 后|S C H C R C U C|S C H C R C U C|
|T C S C H 后|C R C U C|C R C U C|
|T C S C H C R 后|C U C|C U C|
|补测，open 后 capture 请求前|0|0|

六次均返回 owned、running，审计依次为 approved（有独立权时两次）、used、revoked、used。补测两次均为 revoked 后 grant-not-found。已有入口拒绝测试无法覆盖在途撤权。最小修复是把实时授权检查传到底层命令边界，撤销后停止新增暂停和采集。仅在本次确实拥有停止现场且独立清理权有效时允许最小恢复并记录所用授权，否则保留现场并提示人工处理。将矩阵纳入回归。

## 其余核对与复跑

- 父版用 git archive 取 7242901 的 app、host、test、package.json。临时 check 只枚举 COM91，改用父版环境 grant，去掉不存在的审批调用。unknown 挂起 reg pc 得 restore_failed、after unknown、unverified，磁盘 unknown。重新注册时先插入 other，显式 open 后原号 retry-A 发 T C S C H C R C U C。旧键含 client 登记序号和会话。冻结版 host/debug-tool-service.js:354–360、444–446、635–640 另按项目、设备前缀、请求号拒绝。实跑同序与重排均先 stale_session、零启动，显式 open 各自只发 targets，同号重试均 operation-reconciliation-required、增量 0。全程不换号。651–707 先写 running 再执行，确定完成可删除，未决保留。
- 默认入口 app/services.mjs:212–235、host/debug-tool-service.js:1318–1345、1630–1650。关门 list 0，开门无授权查系统列表但返回空，授权仅见 COM91，跨项目空。303A:1001、完整 MAC、候选端口和序列号判重，绑定前后校验，启动参数核 adapter serial。枚举无连接、暂停、复位。wrong、missing、wrongVendor、duplicate、ambiguous 启动和目标命令均 0。外停 T C S C H C 后 external、halted、preserved，无读取、恢复或复位，close 后仍 halted，清理 verified。
- host/actions.js:2076–2077 仅加 shell 管理动作，审批实现不分派调试。项目令牌冒充 shell、root CLI、开发 grant 均被拒。审计核主体、设备、项目、动作、影响、有效期和顺序。git diff 无窗口改动，rg 在 app 排除 services.mjs 后无 debug. 命中，未见新增窗口调用或代发入口。
- 在仓库根执行以下命令。check 各阶段通过，expert 的 review 2/2、split 1/1，S6 requests=0，17 工具 **12,286 / 12,288 B**。定向 116 过、0 失败、1 跳过（Windows stat 不适用 POSIX 0600）。架构含变异 62/62。编码 6/6。按 git show HEAD:<路径> 的字节复算 SHA256.txt 全部 17 项相符。

~~~powershell
$d='deliverables/evidence/debug-preconditions'
node "$d/check.mjs"
node "$d/expert.mjs"
node "$d/encoding.mjs"
node --test --test-concurrency=2 test/debug-five-tools.test.mjs test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs test/host-audit.test.mjs test/client-identity.test.mjs test/device-shell-entry.test.mjs test/debug-openocd-service.test.mjs
node --test test/architecture.test.mjs test/architecture-guard-mutations.test.mjs
~~~

编码另用临时副本在分批汇总返回前比对 paths 与 git ls-files -z 解码数组，逐项同序相等。36 × 80 + 67 = 2,947，合并 Map 大小 2,947，paths.every(p => all.has(p)) 为 true。范围为冻结提交，未含本报告。

## 余项与边界

未验强杀、断电、真实管道竞争及全面多进程一致性。上述双实例复现只验证特定交错。未验窗口审批交互及人类身份认证，留给 Rune 正式入口。未验真机 USB 关联、热插拔、真实 OpenOCD、设备清理及跨文件审计事务。未跑全仓测试。仅提交本报告，未改产品代码，未合 main、推送、打包或接设备。
