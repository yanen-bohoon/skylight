# A 正式替换前置验证（离线）

2026-12-19，Windows / Node v24.15.0。开工核对 `git rev-parse HEAD main` 均为
`7242901b75a692f544357f0196c55df0444940f6`，`git status --short --branch` 仅 devicebar-electron 分支行。
以下 PASS 仅指隔离 Host 和模拟探针的验证范围。真机与正式替换未验，不能据此放行。

## 结果与反例

证据均在 `deliverables/evidence/debug-preconditions/`。各阶段由 check.mjs 启动独立 Node 进程，共用临时
SKYLIGHT_HOME 和 dataDir，真实 createHostServices、ClientRegistry、分派器、HostServer、回环 /rpc 和 /mcp。
只在系统边界替换 serialport 模块和 spawn，检查 adapter serial 参数后运行仓内假进程，记录其 Tcl 命令。
未注入 enumerateProbes、adapterFactory 或 grant 数组。模拟环境下返回的 source 不能当成实测。

| 项目 | 结论 | 复现与证据 |
|---|---|---|
| 1 枚举和预绑定 | 基线 FAIL → PASS（S3 限定） | baseline.txt 中关门和无授权均泄露 3 个串口。counts.txt 的 disabled 为零枚举，scope 无授权空集，批准后只见 COM91，另一项目空集。默认仅接受 303A:1001、唯一端口与唯一完整 MAC 序列号且本项目有连接授权。open 锁内重新枚举，前后验权，按 MAC 传 adapter serial。 |
| 2 错身份零干预 | PASS | scope 中 wrong、missing、wrongVendor、duplicate、ambiguous 均拒绝，starts=0，commands=[]。过滤后统一 probe-ref-not-found，不泄露被隐藏设备。R1 注入夹具另验具体拒绝原因。 |
| 3 F1 审批 | 基线 FAIL → PASS（Host 接口） | baseline.txt 无审批动作。counts.txt 的 audit 显示开发环境 grant 被拒，项目令牌冒充 shell 与 root CLI 均被拒，root shell 批准后 open 成功，活动会话撤销后下一次 capture 立即 grant-not-found，命令增量 0。脚本逐条核对 host-audit.json 的主体、项目、设备、范围、动作、影响、有效期和批准/撤销顺序。 |
| 4 外部停止 | PASS | external 阶段只发一次 halt，拆分外部断点后 state_unknown、external、halted、preserved，无 reg/resume/reset。close 保持 halted，清理 verified，adapterClosed/runClosed 为真。正常运行、已停、未知三态及清理失败见 regression.txt 的 R1/R3、S8 和原状态 unknown 用例。 |
| 5 unknown 重启 | 扩展场景 FAIL → PASS | unknown 模拟读挂起，restore_failed、after unknown、unverified 落盘。trial.txt 中改变注册顺序，旧台账键失配，多发 10 条命令含 halt、reg、resume。counts.txt 两种重启均先 stale_session，启动与请求为 0。显式重新 open 单独产生 targets，之后同号重试均 operation-reconciliation-required，增量 0。expert.txt 中原 S6 requests=0。 |

## 复跑

在仓库根运行，脚本按阶段创建和清理独立临时目录。counts.txt 是逐行 JSON，日志以 UTF-8 LF 保存。

```powershell
$d='deliverables/evidence/debug-preconditions'
node "$d/check.mjs"
node "$d/expert.mjs"
node --test --test-concurrency=2 test/debug-five-tools.test.mjs test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs test/host-audit.test.mjs test/client-identity.test.mjs test/device-shell-entry.test.mjs test/debug-openocd-service.test.mjs
node --test test/debug-five-rework-r1.test.mjs test/host-audit.test.mjs
node "$d/encoding.mjs"
git diff --cached --check
```

- 基线与中间红证来自当时的 check.mjs，后续追加了审计字段、开发授权拒绝原因和显式 open 前的断言。
  重现重排反例可在隔离副本去掉 debug-tool-service.js 的 unresolvedAfterRestart.has 拒绝分支后重跑。
- expert.mjs 在临时副本改写专家绝对路径和 split 夹具路径。初跑遇到旧 UI 导出已移除，去掉两处未使用的
  renderDeviceStatusSummary 导入，未改断言。review 2/2、split 1/1，17 工具 **12,286 / 12,288 B**。
- targeted.txt 为首轮串行 115 过、1 失败、1 跳过。新增前置验权改变 R1 错设备拒绝原因，
  限定到生产审批组合后 regression.txt 为 116 过、0 失败、1 跳过。补充审批字段校验后复跑 check、专家及
  R1/审计，last.txt 为 36 过、0 失败、1 跳过。跳过均为 Windows 不适用 POSIX 0600。
- 原 `node --test test/encoding.test.mjs` 5/6，Windows 一次传全部路径给 git check-attr 报 ENAMETOOLONG。
  encoding.mjs 仅在内存按 80 路径分批，原断言 6/6。SHA256.txt 覆盖实现、脚本与证据。未跑全量。

## 修复与残余

- app/services.mjs 和 host/actions.js 仅在调试门开启时增加壳管理动作 debug.approval，未改公开动作、MCP schema
  或旧入口。host/debug-approvals.js 使用独立授权状态 debug-approvals.json，生产不读取开发 grant。
  批准先记审计再发布，撤销先失效再记审计。host/host-audit.js 沿用原环形日志。接口见 docs/MCP-TOOLS.md。
  信任边界沿用 F1 的 root + shell 及受信隔离目录。未验窗口交互、独立人类身份认证、文件篡改、掉电或多进程一致性。
  状态与审计跨文件无事务，动作审计仍为尽力写入，撤销不回滚在途动作。
- host/debug-tool-service.js 对上次进程未决项额外按项目、设备、请求号阻止重放。登记序号重排时只给对账提示，
  可能保守拒绝同项目另一主体的同号请求。同进程继续按主体隔离。未验强杀与断电。
- 不新增后台扫描或第二套日志。无完整 MAC 即拒绝，未验 USB 复合父设备关联、真实序列号格式、热插拔竞态、
  实物多探针选择、真实停止日志或硬件清理。未启动 Electron 窗口，未接硬件、真实 OpenOCD、串口或 SSH，
  未打包、安装、替换、推送、合并或做性能实验。

## 复核返工 1

基线 `1de9112`，以上为原轮结果。本轮在 Windows、Node v24.15.0 复跑独立评审末尾五条命令，
另跑 `node deliverables/evidence/debug-preconditions/red.mjs`。证据仍在同目录，前缀为 `rework-`。

1. **读失败后退出清空未决记录**。去掉存在性预查，读取仅在 ENOENT 时按空账处理。加载失败后
   所有持久化路径均拒写。check 的 unknown 用真实服务和挂起的假探针生成未决 retry-A。
   restart 后在 eio 进程仅拦截该文件读取并抛 EIO，open 返回 request-ledger-unreadable，
   正常退出后逐字节比对相同。reordered 进程重新排序注册并显式 open，原号返回
   operation-reconciliation-required，命令增量 0。见 rework-check.txt。去掉写保护后
   文件从 702 B 变成 21 B，见 rework-red.txt。
2. **未持锁实例退出覆盖新快照**。生产装配推迟到首次需登记的请求，在同一 SKYLIGHT_HOME 以 wx
   独占创建台账锁才加载，退出最后写完再释放。未取得锁的服务不能加载或写入。
   race 先构造输家，子进程写入 unknown，持锁期间 contender 的 open 被拒且零启动，
   子进程退出后输家在独立 Windows 命名管道上得到 EADDRINUSE 并 dispose。两次均核对原字节，
   后续 restart 重试增量 0。见 rework-check.txt。模拟无锁加载旧快照时只余 21 B，见 rework-red.txt。
   原 R2 S6 夹具曾让两个写者同时存活，现先保存 running 快照，在首实例退出后还原该快照再启动第二实例，
   仍断言同号不触碰硬件。专家 S6 首次也因两个写者同时存活报 EEXIST，expert.mjs 在临时副本中
   于第二实例构造前补首实例 dispose，未改专家原件、台账内容或断言。
3. **在途撤权仍执行命令**。将实时验权传到预检与适配器，逐次核查签发时间、项目、设备、动作、
   影响和有效期。新增可选 cleanupGrantRef，对应独立的单动作 cleanup 授权（control 影响）。
   撤权后仅在清理权有效时核验停止，只有本次 debug-request 且停止令牌未变才允许 resume，
   审计记录清理授权 ID，随后核验状态。无权时不继续读取，保留现场并提示人工处理。
   check 通过 /rpc 审批和撤销，假探针对指定命令延迟回包 150 ms，以撤销响应为界。
   表内为 rework-check.txt 的新增命令，C 为 curstate，U 为 resume。两次 U 各有一条 clean 使用记录。

| 撤销点 | 无清理权 | 有清理权 |
|---|---|---|
| 请求前 | 0 | 0 |
| 预检读状态后 | 0 | 0 |
| halt 后 | 0 | C C U C |
| reg pc 后 | 0 | C U C |

普通 resume 授权对照 halt-resume 为 0。关闭实时检查后 halt-none 再发 reg pc 和 resume，
见 rework-red.txt。red.mjs 只在子进程内存变异，三个断言均捕获回退。

定向 rework-tests.txt 为 116 过、0 失败、1 跳过（Windows 不适用 POSIX 0600），
rework-arch.txt 含变异 62/62，rework-expert.txt 为 3/3，17 工具 12,286 / 12,288 B。
rework-encoding.txt 6/6，沿用分批脚本。未跑全仓，未启动 Electron 或接触设备。管道测试隔离模拟启动顺序，
没有启动完整生产主进程。强杀或断电可能留下锁文件，需确认无存活写者后人工处理，不自动抢锁。
已发命令无法撤回，动作审计仍为尽力写入，未检验真机时序。
