# A 正式替换前置验证返工 2 独立复核（item 118）

**🔴 暂不放行。** 复核 8c39855ae644f509e0a08688c2617619a0c8258b，父 5cd0274，devicebar-electron 开始时干净。上轮两条宽影响反例在签发和 cleanupGrantRef 清理路径均已关闭。但已落盘的多动作清理授权仍可作为普通 grantRef 发起采集，与 docs/MCP-TOOLS.md:724–725 的“多动作的清理授权在签发与使用时均拒绝”不符。

## 阻塞　旧版混合授权仍可作为主授权执行

在仓库根运行 node deliverables/evidence/debug-preconditions/rereview2-boundary.mjs。查看同目录 rereview2-boundary.txt 中 newMixed、old、primary、ordinary。脚本复用 check 的假探针、回环 Host 和身份设置，自行构造请求。primary 记录实际结果，驱动退出 0 不表示该项满足契约。

1. newMixed 在新版通过 root shell 的 /rpc debug.approval 申请 clean，actions 为 [cleanup,capture]，impact 为 [all]，返回 invalid_argument。把同形记录预置到临时目录作为 cleanupGrantRef，halt 后撤主授权，新增命令 0。
2. old 子进程仅在内存加载 6adbf82 的 host/debug-approvals.js，通过相同的正式审批路径签出 test-A 与上述 clean，正常退出。该组与下一组共用临时目录，没有手改审批文件。
3. primary 是新进程，全部产品模块来自 8c39855。用 test-A 打开会话并成功撤销 test-A。随后通过 MCP 发起新的 capture，只传 grantRef=clean，无 cleanupGrantRef。返回 ok=true、after=running。排除 open 后实发 10 条命令，依次为 targets、C、targets esp32s3.cpu0、C、halt、C、reg pc、C、resume、C。C 表示 esp32s3.cpu0 curstate。
4. 这条旧记录确实显式含有 capture，未发现单动作 cleanup 能单独启动采集。问题是新版承诺拒用的多动作记录仍被普通路径接受。ordinary 对照的 [capture] + [all] 正常成功，修复时需保留这一行为。

**原因与最小修复。** host/debug-approvals.js:13–24、81–82 读取并归一化所有记录，返回授权时未排除含 cleanup 的非专用记录。host/debug-tool-service.js:1540–1555、3157–3164、3221–3227 的普通授权调用通用 evaluateGrant，host/debug-grants.js:130–135 按动作包含及 all 判断。精确检查只在签发和 validCleanup 中。建议在生产 grants() 返回可用记录时排除含 cleanup 且 !isCleanupGrant 的项，保留原始记录供审计、撤销，不影响其他授权。补旧版签发后新版重启的回归，断言普通 grantRef 与 cleanupGrantRef 均不能使用该项，普通 capture/all 仍成功。

## 已关闭的反例与边界检查

- host/debug-approvals.js:57–64 在归一化后检查含 cleanup 的待签记录。host/debug-grants.js:40–61、148–152 去空白、去重、区分大小写，专用判断要求两个数组分别只有 cleanup 和 control。host/debug-tool-service.js:3228–3245 每次清理重读并核签发时间、专用范围、项目、设备、有效期和不同 ID。changed 在 halt 后把同 ID、同签发时间的有效清理权改为 all，撤权后零命令。
- 原样复跑上轮驱动。exact 在 halt 后撤权，仅 C C resume C，恢复 running，清理使用 1 次。wildcard 和 mixed 均拒签。check 的 wideAll、wideMixed、persistedAll、persistedMixed 均无额外读取或恢复，tail=[]、unknown、preserved、manual-intervention-required、使用 0 次。原六组、请求前对照、普通 resume 对照及台账用例通过。见 rereview2-rereview-check.txt、rereview2-check.txt。
- 独立补测重复 all、反序混合影响及重复项、多动作、大小写变化，均拒签且作为落盘清理权时撤权后零命令，保留现场，使用 0 次。Control 属非法影响，本组在撤权成功后插入，触发整份授权读取失败关闭，不能据此声称坏记录不影响同文件其他项。只重复精确动作和影响并加空白，归一化后有效，恢复且使用 1 次。该成功恢复的错误详情仍有 manual-intervention-required 提示，和 running/resumed 并存，属原有提示歧义。
- red 五个变异子进程均退出 1，检查了具体失败输出。去签发检查后 wideAll 错误签发，去实时检查后 persistedAll 多发 C C resume C，halt-none 重新读寄存器并恢复，eio 和 race 各将 702 B 台账改成 21 B。见 rereview2-red.txt。

## 复跑与范围

Windows、Node v24.15.0。以下命令均退出 0，汇总见 rereview2-results.txt。

~~~powershell
$d='deliverables/evidence/debug-preconditions'
foreach ($n in 'check','red','expert','encoding','rereview-check','rereview2-boundary') { node "$d/$n.mjs" }
node --test --test-concurrency=2 test/debug-five-tools.test.mjs test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs test/host-audit.test.mjs test/client-identity.test.mjs test/device-shell-entry.test.mjs test/debug-openocd-service.test.mjs
node --test test/architecture.test.mjs test/architecture-guard-mutations.test.mjs
~~~

定向共 120，119 过、0 失败、1 跳过（Windows 不适用 POSIX 0600）。架构含变异 62/62，专家 2+1，直接测 TOOLS 序列化 17 工具 12,286/12,288 B。编码 6/6，另在临时分批脚本比对 git ls-files -z 顺序与汇总 Map，37 × 80 + 10 = 2,970，逐项覆盖冻结文件集。SHA256.txt 列出的 28 项对工作副本和冻结 Git 对象均相符，未覆盖新增 rework2-*、debug-grants.js 及本次改动的测试。

核对 git diff 5cd0274..8c39855，未动上轮复核报告或 rereview-*，未改 MCP 工具面、窗口入口或普通 evaluateGrant。仅提交本轮报告和证据。未跑全仓、接硬件、真实 OpenOCD、串口或 SSH，未安装、打包、推送或合并。未验真机时序、强杀断电、完整多进程争用及窗口交互。
