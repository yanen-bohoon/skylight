# A 正式替换前置验证返工 3 独立复核（item 118）

**🟢 上轮阻塞关闭，离线复验通过。** 对象为 devicebar-electron 的 d94a549237480022f0944df5c4f57ef4a7c66a7a，父 b051bf7，开始时工作区干净。旧版正式签出的 [cleanup,capture] + [all] 记录在新版两条引用路径都被拒。普通 grantRef 原先多发的 10 条命令降至 0。结论仅覆盖受信隔离目录、正常签发数据和模拟探针，不构成真机替换批准。

## 跨版本复现

在仓库根运行 node deliverables/evidence/debug-preconditions/rereview3-independent.mjs。脚本从 6adbf82 取 OS 假探针、Host 装配与 HTTP 辅助函数，自行编写场景和断言。三个独立 Node 进程共用新临时目录。第一进程以内存钩子加载 6adbf82 的 debug-approvals.js、debug-grants.js、debug-tool-service.js，覆盖该版本至冻结版 app、host 的全部差异。后两个进程使用冻结版。见同目录 rereview3-independent.txt。

1. 旧版 root shell 经 /rpc debug.approval 正式签发八条记录，含原反例、重复混排并带首尾空白的动作及影响、cleanup/all、cleanup+connect/all。另试 Cleanup、CLEANUP、clean up、Control，四次均 invalid_argument。精确 cleanup/control 的重复项和空白经去重、修剪后合法。
2. 新版重启后可用数为 4。混合 connect 记录尝试 open 时零启动零命令。正常 open 仅发 targets。四条不合规记录分别作主授权调用 MCP capture，均 grant-not-found，命令增量各 0。文件记录逐项不变。同文件普通 capture/all 实际采集成功并恢复 running。
3. 以合法主授权开始另一次采集，指定原反例为 cleanupGrantRef。假探针执行 halt 后延迟回包，撤销主授权并收到成功响应后命令增量 0，无 reg、resume 或额外状态读取。after=unknown、restore=preserved、manual-intervention-required，服务退出后四条旧记录合计 used 审计为 0。
4. 再次重启后四条旧记录仍可按项目和 ID 找到并撤销。逐条检查撤销后文件不再含该 ID，签发与撤销审计均保留原动作及影响，原反例两次均为 cleanup,capture / all。查询指内部读取、文件及审计可查，未发现新增公开查询接口。

## 生产路径与边界

- app/services.mjs:213–217 将 approvals.grants 交给生产服务。host/debug-approvals.js:12–25 先归一化，81–86 从可用集合排除含 cleanup 的非专用记录，50–56 的撤销仍走未过滤记录。host/debug-grants.js:40–61、148–152 修剪、去重、区分大小写并精确判断专用范围。检查 app、host、scripts，只有审批模块直接访问该文件。host/debug-tool-service.js:252、1348、1528、1545、3220–3242、4583 的枚举、普通验证、实时清理及实验路径均经 grantsNow。生产装配不回退到开发授权。
- diff b051bf7..d94a549 未改通用 evaluateGrant、工具面、窗口入口、既有评审报告或 rereview* 文件。原六组合复跑通过，合法清理在 halt 后仅查状态两次、恢复并读回，在 reg pc 后仅查状态一次、恢复并读回。普通 resume 无法替代清理权。
- 额外用独立临时 JSON 测 grants() 与 evaluateGrant，见 rereview3-synthetic.txt。普通 resume/control、resume/all、capture/all、connect/control 与精确清理通过，含小写 cleanup 的混合记录被过滤。**受信目录边界**：若绕开签发直接写入 [Cleanup,capture] + [all]，大写项不会被识别为 cleanup，普通 capture 仍有效，专用清理无效。旧版实测拒签该组合，新版也有区分大小写的动作白名单，未找到正式签发可达路径。若需抵御手改文件，应在加载时另验动作白名单和文件完整性。

## 回归与反证

Windows、Node v24.15.0。以下命令均退出 0，摘录见 rereview3-results.txt，变异原始输出见 rereview3-red.txt。

~~~powershell
$d='deliverables/evidence/debug-preconditions'
foreach ($n in 'check','red','expert','encoding','rereview-check','rework3-boundary','rereview3-independent') { node "$d/$n.mjs" }
node --test --test-concurrency=2 test/debug-five-tools.test.mjs test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs test/host-audit.test.mjs test/client-identity.test.mjs test/device-shell-entry.test.mjs test/debug-openocd-service.test.mjs
node --test test/architecture.test.mjs test/architecture-guard-mutations.test.mjs
~~~

- 上轮 rereview2-boundary.mjs 另在临时副本只替换清单核对提交 8c39855 为 d94a549 并改绝对导入路径。原 primary 现在 permission_denied、tail=[]，ordinary 成功。上轮原件保留。
- 六项内存变异均因预期断言退出 1。oldMain 移除过滤后实发 10 条并成功，含 halt、reg pc、resume。wideAll 错误签发，persistedAll 放宽专用判断后恢复目标，halt-none 撤权后继续读和恢复，eio、race 均把 702 B 台账覆盖成 21 B。
- 定向 121 项，120 过、0 失败、1 跳过（Windows 不适用 POSIX 0600）。架构含变异 62/62，专家 2+1，编码 6/6。临时补查分批路径顺序与 git ls-files -z 一致，37 × 80 + 29 = 2,989，合并 Map 全覆盖。独立测量 17 个 TOOLS 序列化 12,286 / 12,288 B。SHA256.txt 全部 41 项同时核对冻结对象和工作副本通过。

未验真实设备、强杀断电、任意多进程竞争及窗口审批交互。未跑全仓，未接真实 OpenOCD、串口或 SSH，未安装、打包、推送或合并。仅提交本轮报告与证据。
