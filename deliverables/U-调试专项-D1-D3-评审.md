# U-调试专项 D1–D3 独立评审报告

- **评审对象**：分支 `yanen-bohoon/debug-d0` @ `b06c00a`（D1–D3 实现 `6f08967`、开发记录与证据清单 `f92c7c6`、S2 状态更正 `b06c00a`；基线 `babaa71`）。
- **评审范围**：`host/debug-session.js`、`host/debug-service.js`、`host/debug-sim-adapter.js`、`host/debug-process-adapter.js`、`host/drivers/debug-sim.js`、`host/driver-catalog.js`、`app/services.mjs`、`test/debug-*.test.mjs`、`test/fixtures/debug-fake-tool.mjs`、`scripts/debug-d1/*.mjs`、`deliverables/evidence/debug-d1/*`、开发记录与 D0/S1-S2 文档。
- **评审方式**：逐文件读实现与测试；`git show` 核对提交范围；全量 `npm test` 与定向复跑；Windows Node 复跑 D1 e2e（`--no-window`）与 D3 四态；复跑证据校验/负例/变异；**独立构造 14 组探针**（含 1 组自做变异）；独立重算 MCP 预算与证据 SHA256。
- **评审边界**：未接板、未运行 OpenOCD `init/examine/reset/halt/resume`、未动驱动/注册表/串口/稳定版 Host；只提交本报告，不改产品代码。**模拟通过 ≠ 实机通过**。

---

## 0. 结论

**🔴 需返工/补证（产品代码未发现功能性阻断；2 项交付阻断）。**

> **复评更新（HEAD `6025800`）**：作者已返工，B1/B2 与 N1–N4 已关闭；最终结论以文末《复评（返工后，HEAD 6025800）》为准，**🟢 可进入下一单元**，剩余均为非阻断残余。

D1–D3 的主体实现质量高于本仓库既往同规模批次：F7 壳能力、默认关闭门、绑定/代次/Run、取消链、进度游标、closeOnce、真实子进程八类异常、三态资源与负例/变异红证都能复跑；41 动作 / 12 工具 / 11,791 B / 12,288 B 守卫、日志/审计/会话种类/错误族/DOM 均未被扩写。放入下一单元前必须先解决两项：**① D1 验收口径未满足却被写成“D1 完成”**（窗口不含 operation id，隔离 MCP 结构性不可达）；**② 证据 manifest 把两个被 `.gitignore` 忽略、未入库的 `.log` 当成证据文件**，fresh checkout 无法校验 2/13 条哈希。另有 12 项非阻断问题/风险（含一个会留下“幽灵 busy 设备”的 open 失败副作用、close 无界等待、同 id 晚到帧契约漏洞、Windows 子树回收未验等）。

---

## 1. 阻断问题

### B1　D1 验收“真实 Host / 窗口 / 隔离 MCP 同一操作号”只满足“真实 Host + RPC”，报告却写成“D1 完成”

- **位置**：`deliverables/U-调试专项-D1-D3-开发记录.md:13`（“D1 完成（模拟闭环）”）、`:98`、`:211`（自认窗口无 operation id）、`:271`；`host/drivers/debug-sim.js:75-120`（`action:null`、`entries:['shell']`、`mcp:null`）；`scripts/debug-d1/run-d1-e2e.mjs:108-119`（全程只走 `/rpc`，没有 MCP 客户端）。
- **触发场景**：把本批当作设计 v1.0 “D1 模拟闭环”退出条件验收时。设计原文是“真实 Host 与窗口、隔离 MCP 看见同一操作号及一致事实”；v1.1 §4 也把“工具单独跑通只算链路预检，明窗通过要求经 MCP → Host → 适配器 → 目标，窗口看见同源动作和证据”作为实机口径。
- **实际证据**：
  - 满足：同一个真实 Host 进程内，`op-d1-e2e-run` 贯穿 `run` 发起、`state` 进度（step 0/1/2）、`cancel`（`cancel.operationId`）、`read` 游标（`phases` 含 `started/progress/cancel-requested/cancelled`，`operationIds` 只有它）与 `run` 终态（`session/aborted`、`details.operationId`）。我用 Windows Node 复跑 `--no-window` 再次得到同一结论。
  - 未满足（窗口）：真实 Electron 截图的既有摘要只显示 `[sim] sim-board-1`、六轴 `source=sim:debug`，并明确显示“操作者 / 当前动作 / 阶段 / 进度 / 等待原因：未提供（批次 2）”；**没有 operation id**。开发记录 §3.3/§8.8 自己承认。
  - 未满足（隔离 MCP）：能力声明 `mcp:null`，`TOOL_NAMES` 仍 12 个、无 debug 工具；`/mcp` 只能走 `tools/call` 的 12 个工具，`sim.debug` 不是工具。因此“隔离 MCP 看见同一操作号”在当前契约下**不是没做，而是结构性不可达**。
- **为什么阻塞**：这是本单元的头号退出条件，不是可选增强。开发记录在 §2 表里已把 MCP 工具标“未通过”、在 §3.3/§8.8 标注窗口缺 operation id，但 §0.1 与 §10 仍以“D1 完成 / D1/D2/D3 模拟通过”收口，读结论的人会把它当成三项验收全过。独立评审不能替作者把“部分满足”圆成“完成”。
- **最小修复建议（二选一，需协调方/owner 明确记录）**：
  1. **降级验收并改口径**：把 §0.1/§10 的 D1 状态改为“部分满足：真实 Host + RPC/游标同一 operation id；窗口只有模拟设备事实，无 operation id；隔离 MCP 不可达（mcp:null，公开工具/动作属冻结面）”，并由协调方书面接受该降级；或
  2. **补 MCP/窗口证据**：新增一个隔离测试客户端的 MCP 入口并让窗口摘要显示 operation id/同源动作。前者受 12 KB 预算（需第 13 个工具/公开动作）与冻结面约束，后者受“不新增调试 DOM/不动首屏”约束，均须先过契约评审——不能在本轮静默实现。

### B2　证据 manifest 收录了两个被 `.gitignore` 忽略、未入库的日志，提交本身无法自证

- **位置**：`.gitignore:7`（`*.log`）；`deliverables/evidence/debug-d1/sha256-manifest.json:14`（`d1-e2e.log`）、`:49`（`npm-test.log`）；开发记录 `:186`、`:222`、`:230` 把它们列为证据。
- **触发场景**：在 fresh checkout / CI / 另一台机器上按 manifest 逐文件复算 SHA256，或审计“全量日志原始输出”时。
- **实际证据**：`git cat-file -e HEAD:deliverables/evidence/debug-d1/d1-e2e.log` 与 `.../npm-test.log` 均**不在 HEAD**；`git ls-files deliverables/evidence/debug-d1/` 也没有它们。工作区里确实存在（`d1-e2e.log` 441 B、`npm-test.log` 190,493 B），manifest 的 13 条哈希在我本机全部与工作区一致；但 fresh checkout 后这 2 条必然缺失。`d1-e2e.json`/`npm-test-summary.txt` 是入库的。
- **为什么阻塞**：本批交付的核心卖点是“可复跑证据 + 清单摘要”。manifest 的 `fileCount:13` 里 2 条不在提交中，等于清单对提交不自洽；这不是数值误差，是证据包完整性问题。
- **最小修复建议**：`git add -f deliverables/evidence/debug-d1/d1-e2e.log deliverables/evidence/debug-d1/npm-test.log`（两者合计约 191 KB），重新生成 manifest（其余 11 条哈希不变），再提交；或在 manifest 与开发记录里明确“`.log` 是生成物、不入库、manifest 不计入”，并把它从 `fileCount`/证据索引中移出。前者更符合“原始输出 + 摘要”的既有口径。

---

## 2. 非阻塞问题/风险

> 均已在工作区复现或由代码路径直接确认；不改变 B1/B2 的结论，但建议在进入下一单元前处理前 4 项。

### N1　open 失败会留下“幽灵 busy 设备”和六轴假事实（用户可见副作用）

- **位置**：`host/debug-service.js:246`（先 `refreshAxes`）→ `:249-255`（后 `requireControl`）；测试 `test/debug-service.test.mjs:210-215` 只断言 `stats().sessions===0`。
- **触发场景**：`sim.debug open` 带错误的 `generation`（测试用 99），或 requireControl 因端点代次/绑定失败。
- **实际结果**（独立探针）：`open` 回 `device/stale`、`debug.stats().sessions=0`，但 `devices.state` 已出现 `[sim] d`、`confirmed` 端点、`control.allowed=true`，六轴为 `interface=online / probe=available / target=reachable / cpu=running / occupancy=busy`（source 均 `sim:debug`）。既有窗口摘要按 2s 轮询 `devices.state`，会显示一块没有调试会话却在“busy/running”的模拟板。
- **建议**：把 `refreshAxes` 移到 `requireControl`/`createRun` 成功之后；失败时至少把新建设备的轴写成 `unknown/unavailable`，或在 `DeviceService` 增加回滚/移除。测试补一条“失败 open 后 devices.state 不得显示 busy/running”。

### N2　`state` 读命令每读一次就刷新六轴，违背“state 默认读已有快照”的设计语义

- **位置**：`host/debug-service.js:347`（`if (session.state === 'open') refreshAxes(...)`）。
- **触发场景**：窗口/Agent 轮询 `sim.debug state` 观察进度。
- **为什么是问题**：设计 v1.0 写“`debug.state` 默认读已有快照，过期时返回观测时间和过期原因；主动刷新另作显式动作选项”。当前实现把只读命令做成“每次都重新观测”，会把 TTL/stale 掩盖掉，且让 RPC 读带上写副作用。模拟后端下无实害，但语义会带到真实适配器。
- **建议**：`state` 只读 `summary`/`projection`，不刷新；需要刷新时用显式 `refresh` 命令或在 `run/open/close` 的迁移点写轴。

### N3　`DebugSession.close()` 对“适配器不响应 abort”没有上限，且适配器 close 失败仍宣布 closed/idle

- **位置**：`host/debug-session.js:337-347`（先 `await current.done`，再 `await adapter.close()`，无超时/无隔离态）；`host/debug-service.js:394-410`（close 后无条件 `idleAxes` + `completeRun`）。
- **触发场景**：未来真实 OpenOCD 适配器在安全点卡住、或 `close()` 抛错/杀不掉子进程。
- **实际结果**（独立探针 A5）：一个既不响应 `signal`、也不 resolve 的适配器，`session.close()` 在 300ms 竞速里仍是 `hung`；会话没有 3 秒上限。设计 §8 要求“正常关闭目标 3 秒，超时进入恢复”；§“清理失败”要求“资源进入隔离状态，显示最后证据，不宣布空闲”。当前两层都没有实现。
- **建议**：给 `close()` 加有界等待（例如 3s）并在超时后把会话/设备轴置为隔离态（如 `occupancy=unknown`、`closeReason=close-timeout`），不要无条件 `idleAxes`；适配器返回值带 `closed:false/reason` 时服务层如实透出。

### N4　进程适配器的“晚到帧绝不落到下一条”只在请求 id 不复用时成立

- **位置**：`host/debug-process-adapter.js:193-198`（只按 `id` 查 `pending`）；现有测试 `test/debug-process-adapter.test.mjs:76-92` 用了不同 id（`late-1`/`late-2`）。
- **触发场景**：调用方在超时后复用同一 `id` 发下一条请求。
- **实际结果**（独立探针 B5）：`requestTimeoutMs:60` 的慢回包工具，第一条 `id:'reuse-1'` 超时后立即复用 `id:'reuse-1'` 发第二条；200ms 后第一条的晚到帧被当成第二条的响应，`lateResponses=0`、第二条拿到晚到帧的 `step:3`。当前 `DebugSession` 的 id 是 `${sessionId}:${sequence}:${step}`（会话/序号单调），生产路径不会复用，所以**不阻塞本批**；但适配器文档写的“绝不落到下一条请求上”应补前置条件，或加“已结算 id 墓碑/请求 epoch”防御。
- **建议**：`settle` 时把 id 记入一个有界 `settledIds` 集合，或在线上 id 里带每次运行的 epoch；测试补一条同 id 复用负例。

### N5　工具错误码可透传任意既有前缀（`host/`、`ssh/`、`flash/`…），不限于 `device/*`/`session/*`

- **位置**：`host/debug-process-adapter.js:44-48`（`SERVICE_ERROR_PREFIXES.some(prefix => raw.startsWith(prefix))` 即原样返回）。
- **触发场景**：假进程/真实工具返回 `error.code:"host/internal"` 或 `"ssh/..."`。
- **为什么是问题**：任务要求“错误映射只用既有 `device/*`/`session/*`”；生成侧确实只用这两个族（我逐条 grep 核对过，全部在基线已存在），但透传侧会接受 9 个前缀。工具是本地受控进程、表面仅 shell，风险低；但它能伪造主机/SSH 域错误码，建议收紧。
- **建议**：`domainCodeOf` 只接受 `device/`/`session/` 前缀或 `TOOL_ERROR_MAP`，其他一律 `device/outcome-unknown`；补一条工具返回 `host/internal` 的测试。

### N6　Windows 下只杀直接子进程，未处理子进程树；close 宽限 500ms 也低于设计 3s

- **位置**：`host/debug-process-adapter.js:376-390`（`target.kill('SIGTERM')`/`SIGKILL`，无 Job Object/`taskkill /T`）；`:31`（`DEBUG_CLOSE_GRACE_MS=500`）。
- **触发场景**：真实 OpenOCD 或包装脚本派生出辅助进程后，关闭会话。
- **实际证据**：夹具 `test/fixtures/debug-fake-tool.mjs` 不派生子进程；测试 `test/debug-process-adapter.test.mjs:129-153` 只验证“另一个适配器的直接子进程仍存活”，没有孙进程。我在 Linux 上验证了 SIGTERM 被忽略时 201ms 后 SIGKILL 生效（直接子进程），Windows 未验证。
- **建议**：真实适配器接入前引入 Job Object（Windows）或进程组（POSIX），把“我拥有的树”登记下来；在 Windows 上补一条孙进程夹具测试；把 close 宽限与设计 3s 对齐，或明确记录为何取 500ms。

### N7　`close` 的 `reason` 参数被忽略；`deadlineAt` 在会话层是 no-op；有未使用导入

- **位置**：`host/debug-service.js:398`（`session.close({ reason: 'caller' })`，忽略 `params.reason`）；`host/debug-session.js:214`（`void deadlineAt;`）；`:28`（`deadlineExceededResult` 导入未用）、`:38`（`isPlainObject` 定义未用）。
- **触发场景**：shell 调 `sim.debug close` 带 `reason`（F7 schema 明确描述“Cancel/close reason”），或直接调用 `DebugSession.run({deadlineAt})` 而不经分派器。
- **影响**：close 摘要永远 `closeReason:'caller'`；会话层自己的 deadline 不生效（目前靠分派器 `finalResultOf` 兜住，经 `/rpc` 的测试是绿的）。这是口径/清洁度问题，不是当前路径的功能错误。
- **建议**：close 透传 `reason`；在会话层要么实现 deadline（本地计时器/检查），要么把参数标记为“仅摘要”；删未用导入/helper，或让会话直接用 `deadlineExceededResult`。

### N8　D3 数字表用 MiB 但标 MB，delta 句又换回十进制 MB；口径标签不一致

- **位置**：开发记录 `:155-161`（95.36/95.23/89.02/89.29 实际是 bytes/2^20）与 `:162`（“−6.23 MB/−15.22 MB”是 bytes/1e6）。
- **实际核对**：`resource-3state.json` 的 `workingSetBytes.median` 为 99,991,552 → 95.36 MiB（99.99 MB）；`closed60sVsUnused` 为 −6,234,112 B → −5.95 MiB / −6.23 MB。数据本身同源、可复算，但表头“MB”与 delta 句的换算不一致；`89.29−95.23=−5.94 MiB` 与句中的 −6.23 对不上，容易被读成两套数。
- **建议**：统一用 MiB（或全部十进制 MB）并标明 `2^20`/`1e6`；表格与 delta 用同一换算。

### N9　三态/四态的 A/A 是“两个不同 Host 进程”的对照，且句柄/订阅残留只测了模块计数

- **位置**：`scripts/debug-d1/resource-3state.mjs:249-294`（disabled 与 enabled 是两次独立启动）；`:145`/`:161` 采集了 `handles`，但 `:227-241` 的 summary 没有聚合；报告 `:149-165` 只讨论进程/工作集/私有/CPU 与模块 stats。
- **实际核对**：原始样本的每树句柄数 disabled/unused/used/closed60s = 371/371/372/370，关闭后比未用低 1，说明没有句柄累积——这是支持结论的**现成证据**，但报告没用它；设计要求的“监听/订阅/计时器/在途回调为零”在 Host 层没有直接度量，只有 `sim.debug stats` 的计数。
- **建议**：把句柄中位数/趋势写进报告（至少作为佐证）；把“A/A 是两个进程、不是同一进程 A/A”写明；如需覆盖 Host 级监听/订阅，补 `/proc`/`Get-Process` 句柄类型或 Host 自有计数器。

### N10　证据校验器只覆盖 e2e/resource/budget 三份，`real-tool-check.json` 与两个 `.log` 不在校验范围；负例未覆盖 listeners/pending/漏日志/错版本

- **位置**：`scripts/debug-d1/validate-evidence.mjs:27-33`（只读三份）；`scripts/debug-d1/evidence-checks.mjs:33-35`（`zeroStats` 只查 sessions/timers/listeners/processes，不查 pending）；`scripts/debug-d1/negatives.mjs:25-40`（14 条）。
- **实际核对**：14 条负例全部被拒、原件 `ok:true`（我复跑一致）；负例确实覆盖了模拟冒充实机、六轴伪造、timer 残留、默认关闭会话、operation id 断裂、token 泄漏、游标丢号、窗口无设备、进程残留、60s 非 60s、真工具冒认、第 13 工具、公开动作 42、MCP 未批却写通过。**未覆盖**：listeners 残留、pending 残留、漏日志（e2e 的 `hostLogs` 是空字符串也不会被拒）、真工具 `executed` 被改成 `init` 也不会被拒（校验器根本不读 `real-tool-check.json`）、窗口失败只算 warning（`evidence-checks.mjs:73-77`），所以 `simulatedPass:true` 可以在窗口失败时仍为真。committed run 的窗口是 ok，故不影响本批结论。
- **建议**：把 `real-tool-check.json` 纳入校验（至少断言 `executed` 只含 `--version`、`notExecuted` 含 `init/examine/reset`）；`zeroStats` 加 `pending`；负例各补一条；窗口 `status != ok` 在“D1 窗口验收”模式下应为硬失败，而不是 warning。

### N11　开发记录的两处细节与事实不完全一致（不影响主线）

1. **已知 7 红的归因**：`:178` 写 `host-composition ×2（WSL 无 udevadm）`。实际第一条 `composition: every registered action reaches a real dependency` 在 `test/host-composition.test.mjs:221` 失败于“MCP 项目令牌 + 无 projectKey 提示的 `sessions.list`”，与 udevadm 无关；第二条 `:305` 才是 `spawn udevadm ENOENT`。两条都是基线同名红（既往 MCP-v3 报告已登记），但归因只对第二条成立。建议改成“基线环境红，其中一条为 udevadm”。
2. **S2 提交范围**：`:5`/`:198` 写 `1baecd3`/`b7a841e` “只动 `deliverables/evidence/debug-d0/`、`deliverables/U-调试专项-S*.md` 与 `scripts/debug-d0/`”。实际两条提交还改了 `deliverables/U-调试专项-D0-可复用入口与缺口.md`；仍无产品代码，结论不变，但清单应补 D0 报告，或把表述改成“只动调试专项文档/证据/脚本”。

### N12　e2e 的“同一 operation id”只有派生摘要入库，原始 RPC 请求/响应体被丢掉；进度条数依赖调度

- **位置**：`scripts/debug-d1/run-d1-e2e.mjs:279`（`steps` 收集了完整 `body`，但只写 `name/status/ok/code`）。
- **实际核对**：`d1-e2e.json` 的 `steps`/`run`/`progress` 是提取后的字段；完整响应体只在脚本内存里。我复跑两次都通过，但一次 `cursor.nextCursor:6`、一次 `7`（progress 条目 2 或 3 条），说明条数依赖调度；不变量（同一 op id、取消终态、归零）稳定。
- **建议**：把 `steps` 的完整（脱敏）响应体写进证据文件（本批很小），让“RPC 记录”真正可复核；progress 断言保留“≥2 且 step≥2”即可，报告不要固定写“progress×3”。

### N13　其它小项（建议顺手处理）

- **`sim.debug` 是壳面第三个名字**：`host/actions.js:2223-2234` 的 `shellActions()` 从 2 变 3；不是 `ACTION_LIST`/MCP 公开动作，且默认关闭，测试已逐字更新（`test/device-actions.test.mjs:74`、`test/device-shell-entry.test.mjs:247`）。报告说“未新增公开动作名”在 ACTION_LIST 意义上成立，建议在 §0.5 加一句“壳可见名 +1”。
- **root token 的 shell 声明**：`host/client-identity.js:10-13,68-80` 信任 root token 声明 `shell`；因此“CLI 不可达”是指 CLI 正常以 `cli` 身份调用时不可达，持 root token 的组件声明 `shell` 仍可达——这与 `host.shutdown`/`devices.*` 是同一 F1 模型，不是本批新增旁路。建议报告把“CLI 不可达”限定为“CLI 正常身份”。
- **`resources.exclusive:true` 没有锁支撑**：`host/drivers/debug-sim.js:114` 声明独占，`DebugService` 只做“单设备单活跃会话 + 最多 4 会话”的本地限制；报告已在 §2 标“待评审/H1”，建议在能力描述里也写“无租约”。
- **控制队列没有“等待 8”**：设计 §8 的“在途 1/等待 8”未实现，当前第二条命令直接 `device/busy`；报告 §2 只说“本地限制”，建议显式列为未实现项。
- **没有每动作审计**：只有 `runs.create`（`host/debug-service.js:209-228`），open/close/cancel/read 无审计；报告 §2 已标“待评审”，设计 v1.0 的“每个调试动作继承审计”未满足，建议列进 §8。
- **取消/期限信封不带 `simulated`**：成功/state/read/close 有 `simulated:true`，`cancelledResult`/`deadlineExceededResult`（`host/operation-result.js:160-175`）没有；设计要求“模拟结果必须带 source=simulated”。可在服务层对 sim 来源的终态补 `simulated:true`，或在报告里限定“设备轴/摘要/成功信封带标记”。
- **闭环残留**：关闭后 `sessions` Map 保留一个 closed 会话对象、`DeviceService` 保留 1 条模拟设备记录；均无 timer/listener/process，属数据记录（资源 evidence 句柄 370 vs 未用 371 佐证），报告 §5.2 的口径成立；建议在“资源残留”表中把“数据记录”与“运行时资源”分列。
- **e2e 窗口路径只跑了一次**：committed `window.status:ok` + 截图 + summaryText 可信；我未用窗口模式复跑（用了 `--no-window`），无法独立证明 Electron 窗口路径可重复。见 §4。

---

## 3. 已执行的核对

### 3.1 冻结面 / 入口 / 默认关闭

| 核对 | 方法 | 结果 |
|---|---|---|
| `ACTION_LIST` 41、`TOOL_NAMES` 12、`JSON.stringify(TOOLS)` 11,791 B、守卫 12,288 B | 直接 import `host/protocol.js`/`host/mcp-face.js`；读 `test/mcp-face.test.mjs:423-437` | ✅ 41 / 12 / 11,791 B / 12,288 B；`test/mcp-face.test.mjs` 在 `babaa71..HEAD` 无 diff |
| `sim.debug` F7 声明 | `host/drivers/debug-sim.js:75-120`；`test/debug-service.test.mjs:32-46` | ✅ `action:null`、`entries:['shell']`、`requires:{humanTerminalInput:true}`、`mcp:null`、`front:null`；`actionRowFor` 为 null；`mcpMapping` 无它 |
| 普通 `/rpc` / 项目令牌 / MCP 不可达 | `test/debug-service.test.mjs:167-179`；`host/host-server.js:414-418`（`handlesShell` 只选路）；`host/client-identity.js:68-95`；`host/driver-contract.js:394-409`（`requirementFailure`/`invokeCapability`） | ✅ 普通 `dispatch` 回 `host/internal`；项目令牌回 `host/unauthorized`；MCP 无工具/入口；root+shell 才过 `humanTerminalInput` |
| 默认关闭门 | `host/debug-service.js:26-32`；`test/debug-service.test.mjs:48-68`；Windows e2e 第二个 Host | ✅ `SKYLIGHT_DEBUG_SIM=1` 且非空 `SKYLIGHT_HOME` 才 true；缺一 false；disabled Host `stats.enabled:false`、全 0、`devices=[]`、`probe` 回 `device/unsupported{reason:'debug-sim-disabled'}`，退出码 0 |
| 默认关闭零成本 | 同上 + `resource-3state.json` disabled 态 | ✅ 无设备/端点/计时器/监听/进程；`stats` 全 0 |
| 未新增会话种类/日志 source/审计 debug 词/`debug/` 错误族/DOM/公开动作 | `git diff babaa71..HEAD --name-status`；`rg debug` 扫 `host/protocol.js`/`mcp-face.js`/`host-audit.js`/`log-archive.js`/`session-registry.js`/`operation-result.js`/`client-src/` | ✅ 以上文件零 diff；新代码错误码全部是基线已有 `device/*`/`session/*`；无第二套日志/流/审计/DOM |
| 驱动登记只 +1 行 | `git show 6f08967 -- host/driver-catalog.js` | ✅ 只加 import、数组一项与注释；既有驱动语义未动 |

### 3.2 测试复跑

| 命令 | 结果 |
|---|---|
| `node --test --test-isolation=none test/debug-session.test.mjs test/debug-service.test.mjs test/debug-process-adapter.test.mjs` | **21 tests / 21 pass / 0 fail** |
| `node --test ... test/device-actions.test.mjs test/device-shell-entry.test.mjs test/driver-contract.test.mjs test/demo-driver.test.mjs test/mcp-face.test.mjs` | **58/58 pass** |
| `GIT_DIR=… GIT_WORK_TREE=$PWD npm test` | **tests 1893 / pass 1876 / fail 7 / skipped 10 / duration 374,859 ms / exit 1**；7 红名单与 committed `npm-test.log` 逐条相同：`ensure-electron ×4`、`host-composition ×2`、`intermittent-tools ×1`；无新增红；`shell-mount`/`host-migration` 绿 |
| `node --test test/encoding.test.mjs`（同上 GIT_DIR） | **6/6 pass**（新文件已入库，编码守卫按 index 取样本） |
| 架构守卫（全量内） | LAYERS/L0/G1–G4 未出现在失败名单；`docs/ARCHITECTURE.md` 文档守卫绿 |

### 3.3 证据复跑

| 项 | 复跑/重算 | 结果 |
|---|---|---|
| D1 e2e | Windows Node 24.15.0 `run-d1-e2e.mjs --no-window`（两次） | `simulatedPass:true`、`error` 无；同一 Host 内 `op-d1-e2e-run` 贯穿 run/state/cancel/read（`session/aborted`、`details.operationId` 同号、`read` 含 `cancel-requested`/`cancelled`）；关闭后 stats 全 0；disabled Host 全 0、无设备；两 Host exit 0。**窗口路径未复跑**；committed 截图与 `summaryText` 已读：有 `[sim] sim-board-1`、六轴 `source=sim:debug`，无 operation id，显示“未提供（批次 2）” |
| D3 四态 | Windows Node 复跑 `resource-3state.mjs`（约 90s，含真实 60,000ms 等待） | 进程数四态均 2；工作集 95.68/95.34/88.91/89.13 MiB（committed 95.36/95.23/89.02/89.29，差 ≤0.3 MiB）；used stats `sessions:1/timers:1/listeners:2/processes:0/pending:1`；closed60s 全 0；`devices:1`；`verdict` 三项 true；原始样本句柄 371/371/372/370 |
| MCP 预算 | `node scripts/debug-d1/mcp-budget-13.mjs`；另用独立正则重算 Example 字符 | 12 工具 11,791 B、余 497 B；full-empty 481→12,273；15 字符 496→**12,288**；240 字符 723→**12,515（超 227）**；action-only-empty 275→12,067；Example 合计 **1,176 字符**；删除后 240 字符方案 **11,339 B**；报告把该方案标为“冻结面改写、本轮不实施” ✅ |
| 真工具只读 | `node scripts/debug-d1/real-tool-check.mjs`（默认候选） | `available:true`、`--version` ok（`Open On-Chip Debugger v0.12.0-esp32-20240318`）、5/5 配置存在且有 SHA256；`executed:['--version']`、`notExecuted` 含 init/examine/reset/halt/resume/read_memory/load/flash；脚本只 `spawnSync(command,['--version'])` |
| 证据校验/负例 | `node scripts/debug-d1/validate-evidence.mjs`；`node scripts/debug-d1/negatives.mjs` | 原件 `ok:true`、problems/warnings 空；**14/14 负例被拒**、`missed:[]` |
| 变异 | `node scripts/debug-d1/run-mutations.mjs` | `originalGreen:true`、`restored:true`、`allRed:true`；M1 close 不关适配器、M2 晚到帧错配、M3 close 跳过 idle 轴，均红在对应行为断言上（改的是生产行为，不是断言/标签） |
| 证据清单 | 独立逐文件 SHA256 | 13/13 与 committed manifest 一致（工作区）；**`d1-e2e.log`、`npm-test.log` 不在 HEAD**（B2） |
| 工作区 | `git status --porcelain`（评审前后） | 评审前干净；所有复跑产生的证据文件已 `git checkout --` 还原，最后只新增本报告 |

### 3.4 我独立构造的探针（不依赖作者测试）

| 编号 | 场景 | 结果 |
|---|---|---|
| A1 | open 后未发命令即 close | ✅ 适配器 close 一次、state closed、entries 1（closed）、stats 归零 |
| A2 | `adapter.close` 抛错 + 二次 close | ✅ 会话仍 closed、适配器只调一次、二次 `alreadyClosed:true` |
| A3 | 在途命令连续 cancel 两次 | ✅ 第二次 `alreadyRequested:true`；只有一条 `cancel-requested`；counters.cancelled=1 |
| A4 | close 过程中再 run | ✅ `session/closed`，close 正常完成 |
| A5 | 适配器忽略 abort、永不 resolve | ⚠️ `close()` 300ms 后仍挂起（N3） |
| B1 | 假进程先吐非 JSON 再吐正常帧 | ✅ invalidFrames≥1，请求成功 |
| B2 | 假进程先吐别人的 id 再吐自己的 | ✅ 别人的 id 入 lateResponses，本请求拿自己的值 |
| B3 | 子进程退出后再发请求 | ✅ `device/outcome-unknown{tool-crashed}`，无异常/挂起 |
| B4 | 子进程忽略 SIGTERM | ✅ 201ms 后 SIGKILL，进程消失 |
| B5 | 超时后复用同一请求 id | ❌ 晚到帧被当成新请求的响应（N4，当前会话 id 不复用，不触达） |
| C1 | open→close→reopen；关闭后六轴 | ✅ generation 1→2；关闭后 `cpu=unknown`、`occupancy=idle`，`interface/probe/target` 仍 online/available/reachable（source 仍 sim:debug） |
| C2 | 同设备重复 open、maxSessions 上限 | ✅ `device/busy`；超限 `reason:'session-limit'`；dispose 后 sessions 0 |
| C3 | cancel 传错 operationId / 正确 id | ✅ `cancelled:false{operation-mismatch}` / 正确取消，run 以同号收尾 |
| D1 | 环境门 | ✅ 缺一 false；`SKYLIGHT_HOME` 为真实路径（非隔离）也 true（N13，隔离未校验） |
| E1 | 失败 open（generation 99）后的 `devices.state` | ❌ 留下 `[sim] d`、confirmed 端点、control.allowed、六轴 busy/running（N1） |
| E2 | dispose 时存在在途 run | ✅ 取消、close、stats 归零，run 终态 `session/aborted{reason:'close'}` |
| M-独立 | 删除 `close` 的 `#closePromise` 并发守卫 | ✅ `test/debug-session.test.mjs` 变红：`closeCalls 2 !== 1`；还原后 6/6 绿 |

> 所有探针脚本放在 `/tmp/review-d1/`（不在仓库）；变异后已 `git checkout -- host/debug-session.js` 并确认工作区干净。

---

## 4. 未核对 / 无法核对

1. **真实 OpenOCD 运行期**：未执行 `init/examine/reset/halt/resume/read_memory/load/flash`，未接探针/目标。只读了脚本并用 `--version`/5 个配置哈希复跑真工具只读检查。
2. **真实调试适配器与实机 e2e**：本批没有真实适配器；`MCP→Host→适配器→S3→窗口` 未做。S2 的 CPU0 链路证据（`1baecd3`/`b7a841e`）我只做了文档/提交范围交叉核对，**没有复跑**；CPU1 `Unexpected OCD_ID=0` 未定、连接 reset/halt 副作用未验。
3. **窗口路径**：committed 证据是真实 Electron 44.12.2 窗口（截图已看、`summaryText` 已核），但我用 `--no-window` 复跑，未独立复跑窗口/CDP 路径；该证据为单次运行。
4. **真实进程树/内存预算**：D3 只测 Host 树（模拟后端在 Host 内，无外部工具进程）；真实 OpenOCD 整树、GPU 私有提交、首屏 DOM 计时未测。
5. **Windows 孙进程回收**：只在 Linux 验证直接子进程 SIGKILL；Windows Job Object/子树未验。
6. **稳定版 / 安装目录 / 真实用户数据 / `%APPDATA%\Skylight` / `%LOCALAPPDATA%\skylight` / `~/.dsh`**：未进入、未读写；未改驱动/注册表/PATH/串口/G030；未 push/PR/合入 main。以上来自脚本的临时根与环境重定向、`git` 分支/远端状态与未接硬件的操作边界，不是对全机文件系统的取证。
7. **D1 e2e 的原始 RPC body**：committed 证据是脚本提取后的摘要，不是 wire 级请求/响应；我复跑验证了不变量，但没有逐字节存档。
8. **编码/架构守卫**：全量里通过；编码定向用 `GIT_DIR`/`GIT_WORK_TREE` 指向同一 worktree（WSL 下 `.git` 指针是 Windows 路径），与 Windows 原生 git 的路径不同，但仓库内容/索引一致。

---

## 5. 结论口径

- **代码实现**：D1/D2/D3 的模拟切片质量高，未发现会让冻结面漂移、让 `sim.debug` 越权可达、或让默认关闭产生运行时成本的缺陷；21 条新测、58 条受影响既有测、编码 6 条、变异 3 条均复跑通过。
- **D1 验收**：**部分满足**（真实 Host/RPC/游标同一 operation id 满足；窗口无 operation id；隔离 MCP 结构性不可达）——不得写成“D1 完成”，除非协调方书面接受降级或补做 MCP/窗口路径（B1）。
- **D3 交付**：四态数字同源、可复跑，GC 噪声被正确限定；但“MB/MiB”要统一，“数据记录 vs 运行时资源”要分列，句柄证据可补进报告（N8/N9）。
- **证据**：14 条负例与 3 条变异真实变红；但 manifest 含两个未入库 `.log`（B2），且校验器不覆盖 `real-tool-check.json`/pending/窗口失败硬门（N10）。
- **发布决定**：维持“只交开发线、不自动纳入稳定版”；在 B1/B2 关闭前，不建议把本批标记为可进入下一单元。

---

# 复评（返工后，HEAD `6025800`）

- **复评对象**：`addf236`（dev MCP + 窗口 operation id + N1–N4）、`9497c83`（最终证据/隔离 dispose）、`6025800`（窗口进度证据对齐）。基线为本评审原提交 `6f36a38`；工作区评审前 `git status --porcelain` 为空。
- **复评范围**：只复核 B1、B2、N1–N4 与回归；不重新展开 N5–N13（开发记录 §11 已登记接受/待后续）。
- **复评方式**：读 diff 与完整上下文；全量 `npm test`；定向 29 条新测/58 条受影响既有测/编码；Windows Node 复跑带真实 Electron 窗口的 D1 e2e；独立 24 项 dev MCP 协议/门禁/公开面探针；独立 N1–N4 生命周期探针；复跑 21 条负例、7 条变异；逐文件核对 manifest 与 HEAD。

## 复评结论

**🟢 可进入下一单元。** B1/B2 与 N1–N4 均已关闭；D1 在“隔离 dev MCP 是测试工具、不是产品 MCP 面；产品第 13 个工具仍未通过”的前提下可以记为完成；剩余 7 项为**非阻断**残余（见 §五），无一项改变冻结面、默认关闭、D1 三面同 operation id 或 N1–N4 的目标行为。

## 一、B1：隔离 dev MCP + 窗口 operation id

### 1.1 dev MCP 协议、门禁与公开面（独立探针 24/24）

我未复用它自己的 e2e 客户端，而是另写 `/tmp` 探针：起一个真实 Host（临时 `SKYLIGHT_HOME`），起 `scripts/debug-d1/dev-mcp-server.mjs`，直接以 newline-delimited JSON-RPC 对话。结果：

| 检查 | 结果 |
|---|---|
| 无 `SKYLIGHT_DEBUG_SIM` / 无 `SKYLIGHT_HOME` / 两者都无 | 均**退出码 2**，stderr 为 disabled 文案 |
| `initialize` | `serverInfo.name=skylight-debug-dev-mcp`、`version=0.0.0-dev`、`protocolVersion=2024-11-05` |
| `tools/list` | **恰好 1 个工具 `debug`**；`inputSchema.required=['projectKey','command']`；有 dev-only `operationId` |
| `ping` | 正常空结果 |
| `tools/call open/run/state/cancel/read/close` | 经 Host `/rpc` shell 身份完成；`run` 终态 `session/aborted`、`details.operationId=review-run-1`；`state`、Host RPC `state`、`devices.state.recent.feedback` 三处同号；`close` 后 `stats` 全 0 |
| 未知工具 / 未知方法 / 缺 projectKey / 非法 JSON 行 | `-32602` / `-32601` / tool error / 存活并继续响应 |
| 监听 | 该 dev MCP 进程 `Get-NetTCPConnection` 计数 **0**（纯 stdio） |
| 产品公开面 | `TOOL_NAMES=12`、`JSON.stringify(TOOLS)=11,791 B`、`ACTION_LIST=41`、`TOOL_NAMES` 不含 `debug` |
| 产品引用 | `host/ app/ mcp/ shell/ client-src/` 中无 `dev-mcp/devMcp/DEV_MCP` 引用；dev MCP 只存在于 `scripts/debug-d1/` 与测试 |

`scripts/debug-d1/dev-mcp-server.mjs:31-35` 的门禁与产品 sim 一致（缺一 false）；`:116-127` 失败退出 2；`:145-200` 是标准 `initialize/tools/list/ping/tools/call`；`:131-143` 只读 discovery、带 root token 与 `client.kind:'shell'`，token 不出现在任何响应或证据里。`test/debug-dev-mcp.test.mjs` 只测门禁与声明，真实协议由 e2e/我的探针覆盖。

### 1.2 窗口与 crossSurface

- 我用 Windows Node 复跑完整 `run-d1-e2e.mjs`（**带真实 Electron 窗口**，不是 `--no-window`）：`simulatedPass:true`、`crossSurface={hostRpcVisible:true, mcpVisible:true, windowVisible:true}`、`window.status:ok`、`window.operationIdVisible:true`、`window.showsDebugFeedback:true`、`devMcpDisabledExit.exit:2`、`publicFace.unchanged:true`、`statsAfterClose` 全 0、两个 Host 退出码 0。
- committed 截图我已看：既有摘要的“最近设备反馈”行在截图中可见
  `[来源未验证] [sim] debug op=op-d1-e2e-run · action=debug.run · phase=r…`（既有 `maxWidth:52ch` 的省略号截断）；
  `d1-e2e.json.window.summaryText` 的同一行是完整
  `[来源未验证] 18:40:03.115 [sim] debug op=op-d1-e2e-run · action=debug.run · phase=running · progress=2/32 · session=sim-debug-1 · source=simulated`；
  同一摘要的“操作者 / 当前动作 / 阶段 / 进度 / 等待原因”仍是“未提供（批次 2）”。`window.operationIdVisible=true`、`showsDebugFeedback=true`；`windowSummaryAfterClose.operationIdVisible=true`（phase=cancelled）。
- `host/device-actions.js:376-404` 在既有 `recentProjectionOf` 里加 debug feedback 分支；`:295` 的 `feedbackTextOf` 做 ANSI/控制字符清理并截到 512 字符；`host/debug-service.js:481-505` 生成一行 bounded feedback。`client-src/` 零 diff，无新 DOM/卡片/轮询；窗口的 `[来源未验证]` 是既有客户端对非 `device` 来源的标签，文本里已写 `source=simulated`，开发记录 §3.3 如实列出。
- **D1 判定**：在任务给定的前提下，**可以记为完成**——真实 Host RPC、隔离 dev MCP、真实窗口既有摘要三处看到同一 `op-d1-e2e-run`；窗口固定 operator 行仍“未提供（批次 2）”且被如实说明；产品 MCP 第 13 个工具仍未通过，报告 §0/§8.5/§10 没有把 dev MCP 写成产品 MCP，也没有把 S2 链路预检写成实机 e2e。

### 1.3 `d1-mcp-exchange.json`

- 已入库（HEAD、manifest 14 条之一）；55,207 B；`devMcp` 8 条（initialize/tools/list/open/run/state/cancel/read/close）、`hostRpc` 5 条（devices.state before/after、sim.debug state during/after、stats）。
- 我逐字检查：无 `x-skylight-token` / `token":` / `bearer` / `authorization`；run 请求/响应含同一 `op-d1-e2e-run`；响应是经过 Host 的真实结果，不是脚本伪造的常量。可复核。

## 二、B2：日志入库与 manifest

- `git cat-file -e HEAD:deliverables/evidence/debug-d1/d1-e2e.log` 与 `npm-test.log` **均成功**；`git ls-files deliverables/evidence/debug-d1/` 共 15 个（14 证据 + manifest）。
- `sha256-manifest.json` **fileCount 14 / files 14**；我用 Node 逐条重算工作区 SHA256，**14/14 全一致**；对 14 条逐个 `git cat-file -e HEAD:<path>`，**0 条缺失**；`git status --porcelain --ignored deliverables/evidence/debug-d1/` 无未入库文件。fresh checkout 语义下不再有 manifest 指向不存在文件的问题。
- `npm-test.log` 与摘要均为最终返工后的 1901/1884/7/10；`d1-e2e.log` 是最终 e2e 的 `say` 行；manifest 在 `9497c83` 后重算，`root` 仍是 WSL 路径（跨机只影响可读性，不影响哈希）。

## 三、N1–N4

| 项 | 独立复跑/探针 | 结论 |
|---|---|---|
| N1 open 失败不留幽灵 | 失败 open（generation 99）后 `devices.state` 六轴为 `unknown(open-failed)`（interface/probe/target/cpu/occupancy），firmware `unknown(simulated)`；无 busy/running/reachable；设备记录保留（数据）；服务 `sessions=0`。测试 `test/debug-service.test.mjs:270` 与变异 M4 红 | ✅ 产品路径满足 |
| N2 state 只读快照 | 固定时钟 open 后跳 10s 两次 `state`，target 仍 `unknown(stale)`；run 迁移点后 target 恢复 `reachable`；测试与变异 M5 红 | ✅ |
| N3 close 3s 有界 + isolated | 无 `closeTimeoutMs` 的默认会话（hung adapter）实测 **3004ms** 返回 `{ok:false,isolated:true,reason:'close-timeout'}`；服务回 `device/outcome-unknown`、occupancy `unknown(close-timeout)`、不写 idle；测试 2 条 + 服务 1 条、变异 M6 红 | ✅ |
| N4 已结算 id 复用/晚到帧 | 同 id 复用回 `session/validation-failed{reason:'request-id-reused'}`；旧晚到帧只增 `lateResponses`、不落新请求；换新 id 正常；测试与变异 M7 红 | ✅ |

**残余（非阻断）**：
- **N1 注入缝**：`createDebugService({adapterFactory})` 的工厂抛错时，`host/debug-service.js:298` 之前已经 `activeAxes`，open 抛出后六轴仍 busy/running、Run 仍 running、无会话。`app/services.mjs` 从不传 `adapterFactory`，模拟适配器构造不会抛，故当前产品路径不可达；接真实适配器前应把工厂创建包进 try/catch，失败时 `clearAxes` + `completeRun(unknown)`。
- **N3 isolated 后的命令语义**：`host/debug-service.js:389-392` 先判 `session.state !== 'open'`，所以 isolated 后 `sim.debug run` 回 `session/closed`，而不是 `DebugSession` 的 `device/outcome-unknown`；`close` 回 `device/outcome-unknown`，`state.summary.state=isolated` 正确。隔离态下 `stats` 会显示 `sessions:1`、`pending:1`（资源未释放，符合“隔离”而非“关闭”）；没有恢复/清理入口。建议给 isolated 单独的错误码/恢复说明，或让 session 的 isolated 判断先于服务层 guard。
- **N4 墓碑上限**：`DEBUG_SETTLED_ID_MAX=256`，超过后按插入顺序淘汰；若调用方在淘汰后复用同一 id，极晚帧理论上仍可能落进新请求。当前 `DebugSession` id 是 `sessionId:sequence:step`（单调唯一），生产路径不触发；可在真实适配器单元把上限/代次写进契约。

## 四、回归

| 项 | 复跑结果 |
|---|---|
| 全量 `npm test`（WSL Node 24.15.0，`GIT_DIR`/`GIT_WORK_TREE` 同一 worktree） | **tests 1901 / pass 1884 / fail 7 / skipped 10**，duration **353,522 ms**，exit 1 |
| 7 红 | 与已知基线同名：`ensure-electron`×4、`host-composition`×2、`intermittent-tools`×1；无新增红；`shell-mount`/`host-migration` 绿 |
| 新用例 | **29/29**（DebugSession 8、DebugService 11、进程适配器 9、dev MCP 1） |
| 受影响既有用例 | **58/58**（device-actions/device-shell-entry/driver-contract/demo-driver/mcp-face） |
| 编码守卫 | **6/6**（新文件已入库，按 index） |
| 变异 | `run-mutations.mjs`：originalGreen/restored/allRed 均 true；**M1–M7 全红**，且逐条是生产行为改动（关适配器、id 配对、idle 轴、clearAxes、state 刷新、isolated 返回值、墓碑） |
| 负例/校验 | 21/21 被拒、`missed:[]`、原件 `ok:true`；`validate-evidence` 覆盖 pending、dev MCP 交换、窗口硬门、real-tool `executed` 白名单 |
| 公开面 | `TOOLS` 12 / 11,791 B / 守卫 12,288 B；`ACTION_LIST` 41；`mcp-face.test.mjs` 无 diff；`client-src`、`mcp/`、`shell/`、`app/`、`host/protocol.js`、`host/host-audit.js`、`host/log-archive.js` 等零 diff |
| 隔离/边界 | 未连接稳定版 Host；e2e/资源脚本仍是临时 `SKYLIGHT_HOME` 与重定向 HOME/APPDATA/LOCALAPPDATA/TEMP；未接板、未运行 OpenOCD `init/examine/reset`、未改驱动/注册表；分支无 upstream、无 push/PR/merge；评审前后工作区干净 |
| 报告口径 | §0.1 写“D1 无板模拟验收三处可见”，§3.3 列 `operationIdVisible/showsDebugFeedback/crossSurface`，§8.8 写窗口 op id 可见、固定 operator 行仍“未提供（批次 2）”，§10 写“D1/D2/D3：无板模拟通过”并明确“隔离 dev MCP 不是产品 MCP，也不构成第 13 个产品工具通过”、S2 只是链路预检；与实际证据一致，未见把 dev MCP 写成产品 MCP 或把链路预检写成实机 e2e |

## 五、剩余非阻断/风险（不改变 🟢）

1. **N1 adapterFactory 抛错**（§三残余）：测试注入缝；接真实适配器前修。
2. **N3 isolated 后 run 回 `session/closed`**；隔离态无恢复入口；`stats` sessions 1/pending 1 是隔离而非泄漏，但建议在摘要/文档里直接暴露“isolated，需重启 Host”。
3. **窗口来源标签**：客户端只认 `feedback.source === 'device'`，所以显示 `[来源未验证]`；文本已含 `source=simulated`。未改 `client-src` 是硬约束，属可接受但可读性可改进。
4. **窗口可视截断**：既有 `maxWidth:52ch` 使截图中 `progress=2/32` 被省略号截掉；`summaryText`/DOM 全文有，operation id 可见。若要求截图里也看到 progress，需要 UI 宽度/文案变更（本批禁止）。
5. **窗口 profile 警告**：committed 证据的窗口 stderr 有 `[shell] userData 迁移失败（Failed to get 'appData' path），继续启动`；窗口仍正常显示摘要，属隔离 profile 的启动噪声，不改变摘要证据，但严格说不是“干净 profile”。
6. **dev MCP 的“隔离”只校验非空 `SKYLIGHT_HOME`**：与产品 gate 同一口径；它用 discovery root token，若指向真实 Host，只会打 `sim.debug`（未启用则 `device/unsupported`）。dev 工具可接受；若要把“隔离”做成强约束，需要校验根不在真实用户数据路径。
7. **文档 N11 残余**：开发记录 §11 说“S2 提交范围已改为调试专项文档/证据/脚本”，但 §1/§8（`U-调试专项-D1-D3-开发记录.md:5`、`:209`）仍只写 `deliverables/U-调试专项-S*.md`，漏了同时被 `1baecd3`/`b7a841e` 改动的 `deliverables/U-调试专项-D0-可复用入口与缺口.md`。实质“无产品代码”结论不变，改一行措辞即可。

## 六、未核对/无法核对

1. **真实调试适配器 / 实机 e2e**：仍未做；S2 `1baecd3`/`b7a841e` 我只做文档/提交范围交叉核对，未复跑 OpenOCD/接板；CPU1、reset/halt 副作用未验。
2. **真实 OpenOCD 运行期**：未执行 `init/examine/reset`；真工具只读检查的 `--version`/5 个配置哈希是脚本与证据层面，未连接探针。
3. **真实进程树/内存/GPU**：D3 仍是 Host 树 + 模拟后端；真实 OpenOCD 整树、GPU 私有提交、首屏 DOM 未测。
4. **窗口**：我复跑了一次带真实 Electron 的完整 e2e 并通过；但窗口日志有上述 userData 迁移警告，且该窗口是隔离临时 profile，不是用户日常 profile。
5. **稳定版/安装/真实用户数据/G030/驱动/注册表**：未进入、未读写、未修改；未 push/合并。

## 七、提交

本次复评只追加本文件；未改产品代码、未改证据、未动设备/驱动/稳定版。复评提交后的 HEAD 由 worker_done 报回。
