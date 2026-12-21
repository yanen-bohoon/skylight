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

## 复核返工 2

基线 `5cd0274`，本轮在 WSL2 Linux、Node v24.15.0 复跑（`encoding.mjs` 因工作区 `.git`
记录 Windows 路径，以 `GIT_DIR`/`GIT_WORK_TREE` 指向 worktree 元数据执行）。证据仍在同目录，
前缀为 `rework2-`；复核员提交的报告与 `rereview-*` 文件未改动。

1. **清理授权严格限定 cleanup/control**。`host/debug-grants.js` 新增 `isCleanupGrant`，要求
   归一化后 `actions` 恰为 `[cleanup]`、`impact` 恰为 `[control]`；其他授权仍走通用
   `evaluateGrant`，未改其语义。`host/debug-approvals.js` 的 `approve` 对包含 `cleanup` 的授权
   执行同一检查，宽影响（`all`、`capture,control`）或多动作均以 `invalid_argument` 拒绝，
   审计记 `blocked/invalid-approval`，不写入 `debug-approvals.json`。
   `host/debug-tool-service.js` 在 `captureNow` 每次 `canClean` 时按当前落盘授权复核
   `issuedAt`、精确范围与有效期，因此预先落盘的宽清理授权在使用时同样拒绝。
   `docs/MCP-TOOLS.md` 同步说明签发与使用双重校验。
2. **负例与回归**。`check.mjs` 新增 `wideAll`、`wideMixed`（签发拒绝）与 `persistedAll`、
   `persistedMixed`（预置落盘宽授权）四阶段：在假探针执行 `halt` 后、回包前撤销主授权，
   四组均 `tail=[]`（撤权后零命令、无 `reg`/`resume`）、`after=unknown`、`restore=preserved`、
   `warning=manual-intervention-required`、审计 `clean` 使用 0 次；签发阶段另核对审计与落盘
   均无 `clean`。原有 exact 清理仍为 `C C U C`、`resumed`、使用 1 次；普通 resume 与 capture
   等授权语义未变。见 `rework2-check.txt`。`test/debug-grants.test.mjs` 增补 `isCleanupGrant`
   与 `debug.approval` 签发负例，`test/debug-five-rework-r1.test.mjs` 增补已落盘宽授权在
   `halt` 后主授权过期时使用拒绝、零命令负例。
3. **变异红证**。`red.mjs` 新增 `wideAll`（去掉 `debug-approvals.js` 的清理范围校验）与
   `persistedAll`（去掉 `debug-tool-service.js` 使用时的 `isCleanupGrant` 校验）两项内存变异；
   前者使宽授权签发误通过，后者使落盘宽授权撤销后再次发出 `C C U C` 并 `resumed`，
   两项均因目标断言失败退出 1。原 `eio`、`race`、`halt-none` 仍红。见 `rework2-red.txt`。
4. **独立复跑**。未修改复核员 `rereview-check.mjs` 与 `rereview-*.txt`；通过扩展我方
   `check.mjs`（对清理授权审批结果记录拒绝而非硬断言，成功断言保留在复核脚本会剥离的块内），
   原样运行 `node deliverables/evidence/debug-preconditions/rereview-check.mjs` 退出 0，
   `exact` 仍为 `C C U C`，`wildcard`/`mixed` 显示 `cleanApproval:"invalid_argument"`、
   `tail:[]`、`after:"unknown"`、`restore:"preserved"`、`warning:"manual-intervention-required"`、
   `cleanupUses:0`；`wrongImpact`、`twoActions` 同样签发拒绝。见 `rework2-rereview.txt`，
   无需另建复现脚本。
   - `check` 退出 0（`rework2-check.txt`）；`red` 退出 0（`rework2-red.txt`）；`expert` 2+1
     全过且 `{"tools":17,"bytes":12286}`（`rework2-expert.txt`）；`encoding` 6/6
     （`rework2-encoding.txt`）；`budget.mjs` 17 工具 12,286 / 12,288 B，余 2 B
     （`rework2-budget.txt`）。
   - 定向测试 120 过、0 失败、0 跳过（`rework2-tests.txt`，Linux 下 POSIX 0600 用例正常执行）；
     架构含变异 62/62（`rework2-arch.txt`）。
   - `SHA256.txt` 沿用 28 项清单并更新本轮变更项哈希，`sha256sum -c` 28/28 OK
     （`rework2-sha256.txt`）；新增 `rework2-*` 证据、`host/debug-grants.js` 与测试文件
     未加入该清单以保持 28/28 口径。
5. **边界**。未接真实硬件、真实 OpenOCD、串口或 SSH；未打包、安装、推送或合并 main；
   未改其他工作区与复核员报告/证据；强杀遗留锁人工确认语义不变；仅提交本轮实现、报告与证据。

## 复核返工 3

基线 `b051bf7`，本轮在 WSL2 Linux、Node v24.15.0 复跑（`encoding.mjs` 与跨版本脚本的
`git show` 使用 `GIT_DIR`/`GIT_WORK_TREE` 指向 worktree 元数据）。证据仍在同目录，前缀为
`rework3-`；复核员提交的报告与 `rereview2-*` 文件未改动。

1. **旧版多动作清理授权不再作为普通主授权**。`host/debug-approvals.js` 的 `grants()` 在返回
   可用授权记录时排除含 `cleanup` 且 `!isCleanupGrant` 的归一化记录（例如旧版签出的
   `[cleanup,capture]` + `[all]`）；`read()`/`decide()` 仍读取全部原始落盘记录，撤销、审计与
   落盘查询保留原记录，`revoke` 仍可移除并按原 actions/impact 记审计。未改 `evaluateGrant`
   通用语义、MCP 工具面或窗口入口；`docs/MCP-TOOLS.md` 补充旧记录过滤与保留说明。
2. **跨版本回归**。`check.mjs` 新增 `oldMain`、`oldCleanup`、`oldRevoke`、`oldOrdinary`：
   预置旧版 `[cleanup,capture]`+`[all]` 记录后，新版普通 `grantRef=clean` 返回
   `permission_denied/grant-not-found`、`next=request human approval via debug.approval`，
   撤权后 `tail=[]`、无 halt/reg/resume、`cleanupUses=0`、原始记录仍在且审计记 blocked；
   `cleanupGrantRef=clean` 在 halt 后撤主授权同样 `tail=[]`、`after=unknown`、
   `restore=preserved`、`warning=manual-intervention-required`、`cleanupUses=0`、无 reg/resume；
   `oldRevoke` 撤销成功，审计保留 `cleanup,capture` / `all`，落盘移除后同 ID 可重新签发精确
   cleanup 授权；`oldOrdinary` 的 `[capture]`+`[all]` 对照仍成功（`after=running`、
   `restore=resumed`，实际发出 halt/reg pc/resume）。见 `rework3-check.txt`。
   `rework3-boundary.mjs` 临时加载 `6adbf82` 的 `host/debug-approvals.js` 走正式审批路径签出
   `test-A` 与旧 `clean`，新进程全部模块来自本轮：`primary` 普通 `grantRef` 被拒且零新增命令，
   `cleanupPath` 清理路径被拒并保留现场，`revoke` 成功且审计完整，`ordinary` 仍成功；见
   `rework3-boundary.txt`。`test/debug-grants.test.mjs` 增补可用列表过滤、原始记录保留与撤销
   审计单测。
3. **变异红证**。`red.mjs` 新增 `oldMain` 变异：去掉 `grants()` 新过滤后，`oldMain` 的旧混合
   记录作为普通 `grantRef` 成功发起采集（tail 发出 targets/halt/reg pc/resume 等命令），
   断言失败退出 1。`persistedAll` 变异改为让 `isCleanupGrant` 恒真，仍使落盘宽授权撤权后
   发出 `C C U C` 并 `resumed` 而红；原 `eio`、`race`、`halt-none`、`wideAll` 仍红。
   见 `rework3-red.txt`。
4. **独立复跑**。
   - `check` 退出 0（`rework3-check.txt`）；`red` 退出 0，6 项变异均红（`rework3-red.txt`）；
     `expert` 2+1 全过且 `{"tools":17,"bytes":12286}`（`rework3-expert.txt`）；`encoding` 6/6
     （`rework3-encoding.txt`）；`budget.mjs` 17 工具 12,286 / 12,288 B，余 2 B
     （`rework3-budget.txt`）；`rereview-check` 退出 0，exact 仍 `C C U C`，wildcard/mixed
     仍拒签零命令（`rework3-rereview-check.txt`）。
   - 定向测试 121 过、0 失败、0 跳过（`rework3-tests.txt`）；架构含变异 62/62
     （`rework3-arch.txt`）。
   - 原样运行复核员 `rereview2-boundary.mjs` 退出 1：其开头断言 `SHA256.txt` 每一行同时等于
     `git show 8c39855:<path>` 与本轮工作副本；本轮按要求更新清单并把改动文件纳入后，旧提交
     字节与新工作副本必然不一致，且新文件不在 `8c39855`。未修改复核员文件，失败输出见
     `rework3-rereview2-boundary.txt`；同场景由 `rework3-boundary.mjs` 复现并断言
     `primary`/`old` 被拒、`ordinary` 成功、`revoke` 可用。
   - `SHA256.txt` 更新为 41 项，覆盖本轮改动文件、`host/debug-grants.js`、相关测试、新脚本与
     证据；`sha256sum -c` 41/41 OK（`rework3-sha256.txt`）。自引用的
     `rework3-boundary.txt` 与 `rework3-sha256.txt` 自身不列入清单。
5. **边界**。未接真实硬件、真实 OpenOCD、串口或 SSH；未打包、安装、推送或合并 main；
   未改其他工作区与复核员报告/证据；不扩大权限或工具面；强杀遗留锁人工确认语义不变；
   仅提交本轮实现、报告与证据。
