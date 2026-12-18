# 调试专项 D4：真实 OpenOCD 适配器（Phase A：无板 + 假工具）

- **日期**：2026-12-18。
- **分支/基线**：`yanen-bohoon/debug-d0`，到达 HEAD `e6a44a4`（D1–D3 复评 🟢）；本单元提交后的 HEAD 由 worker_done 报回。
- **工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`。
- **性质**：只做 **Phase A**。未接板、未运行真实 OpenOCD 的 `init/examine/reset/halt/resume/shutdown`，未枚举 USB/COM，未改驱动/注册表/PATH，未进入稳定版安装/真实用户数据/G030/串口；未 push/合并/动 main 或其他工作区。
- **一句话结论**：`debug.openocd` 真实适配器/服务已实现并默认关闭；用**真实子进程 + 真实 127.0.0.1 Tcl socket 的假 OpenOCD** 跑通 open→probe→state→read→close，同一 `op-d4-run-1` 在真实 Host RPC、隔离 dev MCP 与真实 Electron 窗口的既有设备摘要三处可见；关闭后进程/监听/会话/在途/计时器归零。Phase B 首次真实 open 暴露的 `tclScriptFor` 成功分支缺陷已在本轮修复（§0B），并用真 tclsh + 忠实执行包装的假工具做了红证；**这不等于实机通过**：Phase B 重跑、真实 OpenOCD 运行期、CPU1 与 reset/halt 副作用仍未验，产品 MCP 第 13 个工具仍未通过。

---

## 0. 结论摘要

1. **适配器与服务**：`host/debug-openocd-adapter.js` 实现 D1 适配器契约（`request/close/stats` + `output/diagnostics/ownsPid`），`host/debug-openocd-service.js` 复用 `DebugSession` 与 1A 的 Device/Endpoint/Run；入口是 F7 壳能力 `debug.openocd`（`action:null`、`entries:['shell']`、`requires:{humanTerminalInput:true}`、`mcp:null`、`front:null`），与 `sim.debug` 并列但互斥。默认关闭由三条门共同决定，缺一即 `device/unsupported{reason:'debug-openocd-disabled'}`。
2. **控制通道**：`spawn` 用数组传参、不经 shell；参数含 `-s <scripts>`、`gdb_port disabled`、`telnet_port disabled`、`tcl_port 0`、`bindto 127.0.0.1`、`-f board/esp32s3-builtin.cfg`。`tcl_port 0` 是自动挑端口，实际端口只从 `Listening on port <n> for tcl connections` 解析；只连 `127.0.0.1`；Tcl 以 `0x1A` 分帧，命令串行、单在途，超时/取消/畸形/超长/断链一律废弃连接并回收自己 spawn 的进程树。
3. **进程/监听生命周期**：默认关闭与无会话时 0 进程/0 监听；活跃时恰好 1 个 OpenOCD 进程 + 1 个仅回环的 Tcl 监听；干净关闭后 `sessions/timers/listeners/processes/pending` 全 0，pid 不存在，原 Tcl 端口 `ECONNREFUSED`；关闭超时进入隔离态，`occupancy=unknown(close-timeout)`、`restartRequired:true`，不写 idle。
4. **e2e 证据**：假工具 e2e 的 `op-d4-run-1` 在 Host RPC（state 进度）、dev MCP（tools/call 响应）与真实 Electron 窗口既有摘要（`[ocd] debug op=op-d4-run-1 · action=debug.run · phase=running · progress=0/1 · session=openocd-debug-1 · source=openocd`）三处同号；窗口 `operationIdVisible=true`。测试全部标 `fake-openocd`、`realOpenOcdExecuted:false`、`boardConnected:false`、`realDeviceVerified:false`。
5. **测试/变异/负例（返工后）**：D4 累计新增 30 条用例（含本轮 Tcl 包装修复 +1；B1 2、B2 2、N7 4、N3 1；适配器 14、服务 13、dev MCP 1、D1 工厂回滚残余 1、真 Tcl 1），定向 59/59 绿；Windows Node 复跑 29/29 绿（含 `taskkill /T` 孙进程回收）；变异 **20/20 红**；负例 **42/42 被拒**；全量 `npm test` **1931 总 / 1914 过 / 7 红 / 10 跳过**（352,740 ms），7 红与基线同名（`ensure-electron ×4`、`host-composition ×2`、`intermittent-tools ×1`），无新增红；编码守卫 6/6。
6. **冻结面**：未新增 `SESSION_KINDS`、日志 `source:"debug"`、审计 `debug` 词汇、`debug/` 错误族、公开动作、**产品** MCP 工具或调试 DOM；产品面仍 `TOOLS` 12、`JSON.stringify(TOOLS)=11,791 B`、守卫 12,288 B、`ACTION_LIST` 41。**产品 MCP 第 13 个工具仍未通过**；`scripts/debug-d4/dev-mcp-openocd.mjs` 是测试工具，不是产品 MCP 面。
7. **复评返工**：B1 启动顺序（等 CPU0 examination 后再 `targets`）与 B2 连接期日志（全生命周期扫描/锁存 + `targets` 后有界 settle）已修，假工具默认顺序改成真实顺序并新增 `port-before-examine`/`late-connection-logs` 用例与 4 条证据负例；N2 spawn 失败 `close()` 回 ok、N3 open 失败清理失败进 `stranded` 且 stats 不丢进程、N7 `crash-on-open`/`no-connect-halt` 用例、N8 报告/证据订正均已处理。N1/N4/N5/N6 留 Phase B 记录。此前的 `adapterFactory` 回滚、`isolated` `restart-host`、N11 措辞、home 隔离、窗口标签/截断也保持。
8. **未验**：真实 S3 e2e、真实 OpenOCD `init/examine/reset`、CPU1（S2 为 `Unexpected OCD_ID=0`，未定）、连接 reset/halt 与 Reset cause 21 的归因、真实 Tcl 端口日志格式/错误语义、Windows 父进程先退的孙进程、Host 硬崩溃孤儿、探针租约/目标仲裁、GPU/首屏/整树内存预算。Phase B runbook 见 §12。

---

## 0A. 复评返工（B1/B2 阻塞已修，N2/N3/N7/N8 顺手）

- **B1 启动顺序**：启动完成条件从“版本 + Tcl 端口”改为“版本 + Tcl 端口 + MAC + `[esp32s3.cpu0] Examination succeed`”。真实 OpenOCD 的 `server_init`（Tcl 监听）先于 `init`/examination；适配器现在必须等 examination 证据才 connect/发 `targets`。超时按 `tcl-port-timeout`（无端口）/`identity-missing`（无 MAC）/`cpu0-not-examined`（有端口/序列号但未 examine）失败并清理。假工具默认模式改成真实顺序（版本/serial → Tcl 端口 → 延迟 examination → `targets` 在 examination 后回包）；新增 `port-before-examine` 延迟 0/100/400 ms 用例（都等待后成功）与 1000 ms 延迟/150 ms 期限的超时用例；`open` 值新增 `startup:{waitedForExam,waitMs,...}`，用例断言 `targets` 日志在 examination 之后。
- **B2 连接期日志**：`applyLogText` 在整个适配器生命周期持续增量解析（4 KiB 行边界 carry），`toolVersion/serial/cpu0Examined/cpu1Examination/haltedDuringConnect/haltedPc/resetCause` 一旦观测到就锁存，不受有界尾巴淘汰影响；`open` 在 `targets` 回包后做有界 `connectionLogSettleMs`（默认 500 ms，看到 halt+Reset cause 提前结束）再返回。新增 `late-connection-logs` 模式（halt/Reset cause 在 `targets` 后 300 ms）与“settle 之后 400 ms 才到”的持续扫描用例；e2e 的 `open.connectionEvidence` 与 `open.startupLogOrder` 断言 `haltedDuringConnect/haltedPc/resetCause(21)` 被锁存、`targetsBeforeExam:false`。
- **N2**：spawn 的异步 `error` 事件写 `exitInfo`，`stats.processes` 不再把无 pid 的失败 spawn 当活进程；`close()` 回 `ok:true`，有用例断言。
- **N3**：open 的所有失败路径都检查 `closeAdapter` 结果；清理失败把适配器放进服务内 `stranded` 记录，`stats` 仍计入其 `processes/listeners/pending/timers`，后续 `open` 回 `device/busy{reason:'stranded-adapter'}` + `restartRequired`，不丢进程再起第二个；用例覆盖。
- **N7**：补 `crash-on-open`（适配器/服务）与 `no-connect-halt`（适配器/服务）用例；不再只列模式。
- **N8**：报告订正 devMcp 实际 7 条（无 cancel）；定向复跑命令补齐全部调试文件（当前 8 个文件/59 条）；写明 `debug.openocd` 使 `shellActions()` 3→4（`ACTION_LIST` 仍 41）；§5 表头写明 Host 自身 `/rpc` 监听不计入；`real-tool-check.json` 以 Windows Node 复跑，`platform:win32`、`command:C:\Espressif\...`，不再是 WSL 口径。
- **边界不变**：仍未接板、未运行真实 OpenOCD `init/examine/reset`；B1/B2 的修复只在假工具上验证，真实日志顺序/格式仍需 Phase B 复核。

## 0B. Phase B 缺陷修复（Tcl 包装，本轮）

- **来源**：Phase B 第一次真实 `open` 在 `targets` 上失败，记录在 `deliverables/U-调试专项-S3-真实端到端.md` §4：真实 OpenOCD 返回 `can't read "__skylight_ret": no such variable`，适配器映射 `device/outcome-unknown{reason:'tcl-unexpected-response'}`。
- **根因**：`tclScriptFor()` 的成功分支写成 `set __skylight_ret "##SKYLIGHT-OK:$__skylight_ret"`。Tcl 的 `catch script resultVar` 在成功时把结果写入 `resultVar`（这里是 `__skylight_err`），`__skylight_ret` 尚未定义；成功分支读取它必然报 `no such variable`。这是所有 Tcl 命令的共性缺陷，`targets` 只是第一条。
- **为何 Phase A 全绿**：旧假工具只用正则从脚本里取 `catch {...}` 的内层命令，然后直接回写 `##SKYLIGHT-OK/ERR` 前缀，从不执行 Tcl；旧单测也只断言脚本包含固定字符串。真实 Tcl 语义完全没有被覆盖。
- **修复**：成功分支改为 `set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"`；错误分支保持 `$__skylight_err`。代码注释写明 catch 语义与 Phase B 现场。
- **真正的 Tcl 执行用例**：新增 `test/debug-openocd-tcl-wrapper.test.mjs`，用本机真实 `C:\Espressif\tools\idf-git\2.44.0\mingw64\bin\tclsh.exe`（WSL 走 `/mnt/c/...`；找不到时跳过）执行生成的包装：
  - `stub_ok` → `##SKYLIGHT-OK:value-42`；
  - `stub_err` → `##SKYLIGHT-ERR:boom`；
  - 旧形状（成功分支 `$__skylight_ret`）在全新解释器里报 `can't read "__skylight_ret": no such variable`，且不产生成功前缀。
- **假工具不再无视包装**：`test/fixtures/debug-fake-openocd.mjs` 现在解析 `if {[catch {...} __skylight_err]} {...} else {...}`，按 Tcl 语义执行 `set __skylight_ret` 的变量替换；成功结果来自 `__skylight_err`，成功分支引用未定义变量时按真实 Tcl 返回 `can't read ...: no such variable`。旧 bug 会让假工具单测/e2e 变红。
- **变异红证**：新增 `M27 tcl-wrapper-success-reads-ret`（恢复 `$__skylight_ret`）。20/20 变异全红；M27 的失败列表包含适配器 open 用例与 tclsh 用例（`mutations.json`/`mutations.txt` 记录 `actual:'' vs expected:'##SKYLIGHT-OK:value-42'`）。
- **计数**：定向 **59/59**（8 个文件）、Windows **29/29**、全量 **1931/1914/7/10**、编码 6/6、变异 **20/20**、负例 **42/42**。
- **边界**：本轮只做修复与无板验证；未接板、未运行真实 OpenOCD `init/examine/reset`。Phase B 重跑等定点复核后由 Phase B worker 执行；S3 报告仍保留第一次失败记录。

---

## 1. 交付物与变更清单

| 类别 | 文件 | 说明 |
|---|---|---|
| 门禁 | `host/debug-gate.js` | 共用隔离根判定：非空、绝对路径、拒绝真实用户数据根（`os.userInfo().homedir`，不受 HOME/USERPROFILE 重定向影响）；D1/D4 共用 |
| 适配器 | `host/debug-openocd-adapter.js` | 进程 + Tcl RPC 控制口；参数数组、端口解析、0x1A 分帧、串行队列、超时/取消/畸形/超长、进程树回收、有界输出、`diagnostics()` |
| 服务 | `host/debug-openocd-service.js` | 默认关闭门、Device/Endpoint/Run 登记、open/state/run/read/cancel/close/stats、feedback、dispose；复用 `DebugSession` |
| 能力声明 | `host/drivers/debug-openocd.js` | `debug.openocd` F7 壳能力；参数 checks；不占公开动作/MCP |
| 装配 | `host/driver-catalog.js`、`app/services.mjs` | 驱动 +1、服务 +1、`dispose` +1；公开面不变 |
| 会话 | `host/debug-session.js` | 新增 `execute()`（单命令复用状态机）；隔离摘要新增 `restartRequired`/`recovery` |
| 宿主投影 | `host/device-actions.js` | 既有 `devices.state.recent.feedback` 同时支持模拟与真实调试；不新增 DOM/卡片/轮询 |
| D1 修复 | `host/debug-service.js` | `adapterFactory` 抛错/无效时 `clearAxes` + `completeRun(unknown)`，不再留幽灵 busy/Run |
| D1 门禁 | `scripts/debug-d1/dev-mcp-server.mjs` | 改用共用隔离根判定（拒绝真实用户根/相对路径） |
| 测试 | `test/debug-openocd-adapter.test.mjs`、`test/debug-openocd-service.test.mjs`、`test/debug-dev-mcp-openocd.test.mjs`、`test/fixtures/debug-fake-openocd.mjs` | 新增 29 条（含 1 条真 tclsh 包装用例）；另 `test/debug-service.test.mjs` +1 条工厂回滚（共 30）；两处壳能力名单同步为 4 个 |
| dev MCP | `scripts/debug-d4/dev-mcp-openocd.mjs` | stdio JSON-RPC，1 个 dev-only `debug` 工具，转发 `debug.openocd`；三条门禁 |
| 脚本 | `scripts/debug-d4/run-d4-e2e.mjs`、`real-tool-check.mjs`、`resource-sampling.mjs`、`evidence-checks.mjs`、`validate-evidence.mjs`、`negatives.mjs`、`run-mutations.mjs` | e2e/只读检查/采样/校验/负例/变异 |
| 证据 | `deliverables/evidence/debug-d4/` | e2e、dev MCP 原始交换、窗口截图、真工具只读、采样、校验、负例、变异、全量日志、Windows 复跑、manifest |
| 报告 | 本文件 | 契约、设计、证据、未验、Phase B runbook |

**未改**：`host/protocol.js`、`host/mcp-face.js`、`host/actions.js`、`host/device-model.js`、`host/device-service.js`、`host/device-observation.js`、`host/session-registry.js`、`host/log-archive.js`、`host/host-audit.js`、`host/operation-result.js`、`client-src/`、`client.js`、`shell/`、`mcp/`、`package.json`、`.gitattributes`、稳定版/安装线。

---

## 2. 契约决策（先决策，后实现）

| 面 | 决策 | 状态 |
|---|---|---|
| 能力名 | `debug.openocd`；F7 纯数据声明：`action:null`、`entries:['shell']`、`requires:{humanTerminalInput:true}`、`mcp:null`、`front:null`。与 `sim.debug` 并列；同一 Host 同时只允许一个调试后端（`SKYLIGHT_DEBUG_SIM=1` 与 `SKYLIGHT_DEBUG_OPENOCD=1` 同开时后者拒绝启用） | 已实现；非公开动作 |
| 默认关闭门 | `SKYLIGHT_DEBUG_OPENOCD=1` **且** 显式、绝对、非真实用户数据根的 `SKYLIGHT_HOME` **且** 显式绝对 `SKYLIGHT_OPENOCD_PATH`；缺一 `device/unsupported{reason:'debug-openocd-disabled'}`，`stats.enabled:false` 且全 0 | 已实现；三条缺一有用例 |
| 脚本目录 | `SKYLIGHT_OPENOCD_SCRIPTS` 可显式给；否则从工具路径推导 `<root>/share/openocd/scripts`。open 前检查 `board/esp32s3-builtin.cfg` 存在 | 已实现 |
| 测试接缝 | `SKYLIGHT_OPENOCD_PREFIX_ARGS`（JSON 字符串数组，至多 16×4096 字符）只给假工具 e2e 用；生产不设；仍以数组传 `spawn`，不经 shell | 已实现；报告明确 |
| 会话 | 复用 D1 `DebugSession` 的状态机/generation/单在途/取消/期限/closeOnce/进度游标/摘要，并新增 `execute()` 跑单命令（open 是身份 bootstrap，见下）。不新增 `SESSION_KINDS`、不把调试会话放进 `SessionRegistry`/`sessions.list` | 已实现 |
| open 与会话 | open 先由适配器拿到 MAC/targets/CPU0 证据，**再**登记 Device/Endpoint/Run 并创建 `DebugSession`；因此所有会话命令都绑定真实 deviceId。open 的 operation id 由服务的 open 记录进入既有摘要 feedback（`action=debug.open`）；run/close 等走 `DebugSession` | 已实现；review 可见的取舍 |
| 操作集 | `open`（启动/连 Tcl/`targets`/核对 MAC/CPU0）、`state`（只读缓存，不刷六轴）、`read`（游标）、`cancel`（幂等）、`run`（= probe：`targets cpu0` → `halt` → `reg pc/ps/a1` → `resume`）、`close`、`stats` | 已实现 |
| 控制副作用 | 只 halt/读三个寄存器/resume；不 reset、不 flash/load、不写内存、不设断点、不写 eFuse、不强制 CPU1 examine；不承诺无扰 | 已实现；代码中无这些命令 |
| 启动完成条件 | 版本 + Tcl 端口 + MAC + `[esp32s3.cpu0] Examination succeed` 四条都到才 connect/发 `targets`；否则按端口/身份/examination 超时失败并清理（B1） | 已实现；B1 用例 + M22 |
| 连接期日志 | 全生命周期持续增量扫描并锁存；`targets` 后最多 500 ms settle；`haltedDuringConnect/haltedPc/resetCause` 不被尾巴淘汰（B2） | 已实现；B2 用例 + M23/M24 |
| Device/Endpoint | deviceId `esp32s3:<MAC>`；身份证据 `device-identity=MAC, source:'openocd'`；端点 `usb-jtag:<MAC>`、kind `probe`、locator `usb-jtag://303A:1001/<MAC>`、binding 由 MAC 证据确认；六轴 source 全部 `openocd` | 已实现 |
| 与串口关系 | 调试端点与串口端点分开登记；不查询/合并 COM19，不声称统一。证据里 `serialRelation:{unified:false,note:...}` | 已实现；未创建串口端点 |
| Run | `createRun` 建、正常关闭 `completeRun(stopped)`、隔离/目标未知 `completeRun(unknown)`；bootEpoch 无可靠证据，固定 0 并如实记录 | 已实现 |
| 错误族 | 只使用既有 `device/*`（unsupported/busy/not-found/stale/ambiguous/target-absent/outcome-unknown）与 `session/*`（aborted/closed/validation-failed）；不新增 `debug/`，不透传 `host/`/`ssh/`/`flash/` | 已实现；负例/用例断言 |
| 关闭语义 | 先取消并等待在途命令（`DebugSession` 3 s），再发 `shutdown` + 关闭 socket；适配器宽限 1 s 后回收自己 spawn 的进程树；超时/失败进入 `isolated`，`occupancy=unknown`，回 `device/outcome-unknown`，不宣布 idle；隔离摘要 `restartRequired:true`/`recovery:'restart-host'` | 已实现；用例 + 变异 |
| 目标状态未知的关闭 | 若 halt/resume 在途被取消/超时/断链，进程虽回收但 `occupancy` 写 `unknown(outcome-unknown)`，`completeRun(unknown)`，close 值 `targetState:'unknown'` | 已实现；用例 + 变异 |
| 审计/日志 | 只复用既有 `runs.create` 审计（`sessionType:'device'`，`details:{runId,deviceId}`）；不新增 `source:"debug"`、第二套日志/流/WS；调试证据在文件/证据目录，不冒充日志归档 | 已实现 |
| 窗口 | 复用既有 `devices.state.recent.feedback` 一行，不新增 DOM/卡片/轮询；操作者固定行仍“未提供（批次 2）” | 已实现；`client-src` 零 diff |
| 产品 MCP | 不注册第 13 个工具、不新增公开动作；`TOOLS` 12/11,791 B/守卫 12,288 B、`ACTION_LIST` 41 | **未通过**（保持） |
| 隔离 dev MCP | `scripts/debug-d4/dev-mcp-openocd.mjs`：stdio、1 个 dev-only `debug` 工具、转发 Host `/rpc` 的 shell 身份；三条门禁缺一退出码 2；不是产品 MCP 面 | 已实现；证据用 |

---

## 3. 工具版本、路径与 SHA256（只读记录）

真工具只做 `--version` 与固定脚本 SHA256；**未执行** `init/examine/reset/halt/resume/shutdown/read_memory/load/flash`，未接探针/板。

| 项 | 值 |
|---|---|
| 可执行 | `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe` |
| 字节数 | 4,131,328 B |
| SHA256 | `46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878` |
| 版本 | `Open On-Chip Debugger v0.12.0-esp32-20240318 (2024-03-18-18:26)`；与代码内 pin `v0.12.0-esp32-20240318` 一致 |
| 适配器运行期 | 启动后解析版本行；不一致直接 `device/unsupported{reason:'tool-version-mismatch'}` 并回收进程（假工具用例覆盖） |
| `board/esp32s3-builtin.cfg` | 411 B `62f5bb4f81cf28455bab48d158227c3f4f280dcaab0838e0472c4249e7696611` |
| `interface/esp_usb_jtag.cfg` | 213 B `3e67427070e6cc2b8a66db24f9e1b4aa871de2df6f6bb6ea0471fbe922fcd645` |
| `target/esp32s3.cfg` | 2,105 B `e0fdfb026acd3153e7a323110ec50acb9bfed420317bd58cc21418cc6757c385` |
| `target/esp_common.cfg` | 16,880 B `1602a5b9dc1c32bf155b6fd356e93b104dbf19ad58c07a226131cf191e758451` |
| `target/xtensa-core-esp32s3.cfg` | 8,143 B `dd8efa7799d0523073acc4b7ee8ad65624627912e3b26cf942a2e912f9a6962c` |

证据：`deliverables/evidence/debug-d4/real-tool-check.json`。本轮返工后用 Windows Node 复跑：`platform:'win32'`、`command:'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\bin\\openocd.exe'`；`available:true`、`version.ok:true`、`matchesExpected:true`、脚本 5/5、`executed:['--version']`、`boardConnected:false`。**这只是工具文件核对，不是接板证据。**

---

## 4. 适配器设计（`host/debug-openocd-adapter.js`）

### 4.1 启动参数（数组，不经 shell）

```text
<command> [测试前缀参数...] \
  -s <scriptsDir> \
  -c 'gdb_port disabled' \
  -c 'telnet_port disabled' \
  -c 'tcl_port 0' \
  -c 'bindto 127.0.0.1' \
  -f board/esp32s3-builtin.cfg
```

- `gdb_port`/`telnet_port` 必须 disabled；`tcl_port 0` 的含义是**自动挑端口**，不是禁用。适配器不假设默认 6666，只从日志 `Listening on port <n> for tcl connections` 解析，端口必须是 1–65535 的整数。
- 只 `net.connect({host:'127.0.0.1', port})`；无其他主机名/接口路径。
- 未使用 `shell:true`；前缀参数只用于假工具 e2e（`SKYLIGHT_OPENOCD_PREFIX_ARGS`），生产不设。

### 4.2 Tcl 控制口

- **分帧**：命令文本 + `0x1A`；响应以 `0x1A` 结束。响应上限 64 KiB（可配置），超限映射 `device/unsupported{reason:'tcl-response-too-large'}`。
- **错误语义不靠猜**：每条命令包一层固定 Tcl。`catch script resultVar` 在成功和失败时都把结果/错误写进 `__skylight_err`；`__skylight_ret` 只由包装创建：
  ```tcl
  if {[catch {<command>} __skylight_err]} {
    set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"
  } else {
    set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"
  }
  ```
  响应只接受这两个前缀；其他文本映射 `device/outcome-unknown{reason:'tcl-unexpected-response'}`。命令来自固定白名单，不拼接调用方输入。**成功分支曾误读 `$__skylight_ret`，Phase B 实机在第一条 `targets` 上失败；修复与红证见 §0B。**
- **串行**：内部 Promise 队列，一条在途；`DebugSession.execute` 也保证单在途。
- **超时/取消/畸形/超长/断链**：立即结算在途命令 → 销毁 socket → 回收自己 spawn 的进程树；绝不把连接留给下一条命令。超时用统一 `deadlineExceededResult`（`session/aborted`、`timeout:true`、同 operation id）；取消用 `cancelledResult`。
- **晚到回应**：socket 已销毁，晚到帧没有可投递的对象；若在销毁前到达，`pending===null` 时只计 `lateResponses` 丢弃。
- **有界输出**：stdout/stderr 复用 F3 `createBoundedText`（256 KiB 尾巴）；不无界 `+=`。
- **生命周期计数**：`stats()` 暴露 `processes/timers/listeners/pending/pid/tclPort/opened/targetStateUnknown/lateResponses/timeouts/...`；`listeners` 是 socket + signal 监听，不是 TCP 监听数（TCP 监听为 1 个）。

### 4.3 启动完成与连接期日志（B1/B2）

- **启动完成条件**：必须同时看到版本行、`Listening on port <n> for tcl connections`、`esp_usb_jtag: serial (<MAC>)` 与 `[esp32s3.cpu0] Examination succeed`。真实 OpenOCD 的 Tcl 监听先于 `init`/examination，所以“端口+版本”不能作为完成条件；在 examination 证据出现前不 connect、不发 `targets`。
- **启动超时分类**：无端口 → `device/outcome-unknown{reason:'tcl-port-timeout'}`；有端口无 MAC → `identity-missing`；有端口/MAC 无 examination → `device/target-absent{reason:'cpu0-not-examined'}`。三种都回收进程。
- **日志生命周期**：每个 stdout/stderr 数据块都做增量解析（4 KiB carry 处理行被切断），证据字段一旦观测到就锁存；有界尾巴只用于 `diagnostics`/输出，不决定“是否看见过”。
- **连接期 settle**：`targets` 回包后最多等 `connectionLogSettleMs`（默认 500 ms），看到 `Target halted` + `Reset cause` 就提前结束；open 值记录 `startup:{waitedForExam,waitMs,connectionLogSettleMs,connectionLogsObserved}` 与 `connectionEvidence`。
- **假工具真实顺序**：默认模式先打印版本/serial，再监听并打印 Tcl 端口，随后（按 `FAKE_EXAMINE_DELAY_MS`）打印 examination；`targets` 只在 examination 后回包。`port-before-examine` 用同一路径做 0/100/400 ms 延迟；`late-connection-logs` 在 `targets` 后延迟打印 halt/Reset cause，`FAKE_LATE_LOGS_MS` 控制延迟。

### 4.4 操作

| 方法 | 行为 |
|---|---|
| `open` | 启动进程、等版本+端口、连接 Tcl、`targets` 必须含 `esp32s3.cpu0`；从日志解析 `esp_usb_jtag: serial (<MAC>)`、`[esp32s3.cpu0] Examination succeed`、CPU1 examination 结果、`Target halted, PC=...`、`Reset cause (n) - (...)`。返回 MAC/deviceId/locator/targets/cpu0/cpu1/resetCause/haltedDuringConnect/haltedPc/tclPort/pid。缺 MAC/CPU0 证据即失败并清理。 |
| `status` | 只读 `targets` 复核 CPU0；供 run 前的链路复核。Tcl 级错误不杀进程；协议/超时错误杀进程。 |
| `probe`（服务命令名 `run`） | `targets esp32s3.cpu0` → `halt` → `reg pc` → `reg ps` → `reg a1` → `resume`。读取失败仍尝试 resume；取消/断链后若无法 resume，`targetStateUnknown=true`。不读 CPU1、不 reset、不写内存。 |
| `close` | 先结算在途命令；socket 可用时发裸 `shutdown` + `0x1A`；1 s 内未退出则回收进程树；销毁 socket、清计时器；返回 `{closed,tclPort,pid,exitCode,targetStateUnknown}`。失败 `reason:'process-kill-timeout'`。 |

### 4.4 进程树回收（N6）

- **Windows**：`taskkill /PID <pid> /T /F`（只针对自己 spawn 的 pid；不按映像名扫）。
- **POSIX**：子进程以 `detached:true` 启动（自成一个进程组），`process.kill(-pid,'SIGKILL')`；失败回退直接 pid。
- 测试证明：假工具派生子进程时，close 后父/孙都不存在；另一个适配器的进程仍存活。Windows Node 复跑 29/29 绿（`windows-debug-tests.txt`）。
- **未实现 Job Object**：若真实工具在 `shutdown` 时优雅退出却留下脱离的孙进程，父 pid 已不存在，`taskkill /T` 找不到它们。Phase B 必须观察并记录；这是已知残余，不伪装成完整树保证。

### 4.5 错误映射

| 场景 | 结果 |
|---|---|
| 工具缺失/启动 ENOENT | `device/unsupported{reason:'tool-missing'}` |
| 版本不符 | `device/unsupported{reason:'tool-version-mismatch'}` |
| Tcl 端口绑定失败/占用 | `device/busy{reason:'tcl-port-busy'}` |
| 启动期无端口/超时 | `device/outcome-unknown{reason:'tcl-port-timeout'}` |
| 设备未找到（无探针） | `device/unsupported{reason:'probe-not-found'}` |
| CPU0 未 examine / 目标缺失 | `device/target-absent{reason:'cpu0-not-examined'/'cpu0-target-missing'}` |
| 无 MAC | `device/outcome-unknown{reason:'identity-missing'}` |
| 命令 Tcl 错误 | `device/outcome-unknown{reason:'tcl-command-failed'}`（"not examined" 归 `device/target-absent`） |
| 命令超时 | `session/aborted` + `timeout:true`（同 operation id） |
| 畸形/超长响应 | `device/outcome-unknown{reason:'tcl-unexpected-response'}` / `device/unsupported{reason:'tcl-response-too-large'}` |
| 进程崩溃/链路断开 | `device/outcome-unknown{reason:'tool-crashed'/'tcl-link-closed'}` |

全部经 `SERVICE_ERROR_PREFIXES` 断言，未新增前缀。

---

## 5. 端口/进程生命周期（实测证据）

| 状态 | 进程 | TCP 监听 | sessions/timers/listeners/processes/pending | 证据 |
|---|---:|---|---:|---|
| 默认关闭/无会话 | 0 | 0 | 0/0/0/0/0 | `d4-e2e.json.disabled.stats`；`test` 默认关闭用例 |
| open 后空闲 | 1（假 OpenOCD） | 1（仅 `127.0.0.1:<tclPort>`） | 1/0/1/1/0 | `port-process-sampling.ndjson` seq 1–3；`d4-e2e.json.open.runtime` |
| probe 在途 | 1 | 1 | 1/1/3/1/1（`listeners` 含 socket+signal 监听） | `d4-e2e.json.runtimeDuringRun` |
| probe 完成 | 1 | 1 | 1/0/1/1/0 | `resource-sampling.json.run` |
| 干净关闭后 | 0 | 0（原端口 `ECONNREFUSED`） | 0/0/0/0/0 | `d4-e2e.json.close.*`；采样 seq 9–12 |
| 关闭超时（隔离） | 可能仍为 1 | 可能仍在 | 隔离态不归零，`isolated:1`；`occupancy=unknown(close-timeout)`、`restartRequired:true` | 服务隔离用例；D1 N3 同口径 |

本次 Windows e2e 示例：`tclPort=62049`、假工具 `pid=20092`；`open.startup.waitMs=124`、`connectionLogSettleMs=27`；关闭后 `pidAliveAfterClose=false`、`tcpPortAfterClose=ECONNREFUSED`。运行中 `processes:1`、`listeners:3`（1 TCP + 2 signal 监听）、`pending:1`；关闭后全 0。端口/pid 是本次运行值，不是固定端口。
**口径**：本表是 `debug.openocd` 服务的统计口径，不含 Host 自身的 `/rpc`/`/health` 监听和 Host 进程；Host 仍需 `/rpc` 才能被 dev MCP/窗口调用，所以“0 监听”指**调试服务/OpenOCD 侧**，不是 OS 级零监听。

---

## 6. Device / Endpoint / Run 与窗口/MCP 证据

### 6.1 真实身份与模型

- **Device**：`deviceId='esp32s3:CC:68:C7:8D:B4:0C'`，alias `ESP32-S3 CC:68:C7:8D:B4:0C`，`identityEvidence:[{kind:'device-identity',value:'CC:68:C7:8D:B4:0C',source:'openocd'}]`。不使用模拟别名、`sim:` 证据或 COM 号作为身份。
- **Endpoint**：`endpointId='usb-jtag:CC:68:C7:8D:B4:0C'`，kind `probe`，locator `usb-jtag://303A:1001/CC:68:C7:8D:B4:0C`，binding `confirmed`（MAC 的 `device-identity` 证据与唯一设备匹配），generation 1，source `openocd`。
- **Run**：open 成功后 `createRun`；正常关闭 `stopped`，目标状态未知/隔离 `unknown`。bootEpoch 无证据，固定 0。
- **六轴**：open 后 `interface=online/probe=available/target=reachable`、`cpu=halted`（本次连接日志有 `Target halted`）或 `unknown(cpu-state-not-observed)`、`firmware=unknown(image-unverified)`、`occupancy=busy`；probe resume 后 `cpu=running`；干净关闭 `cpu=unknown(debug-closed)`、`occupancy=idle`；目标未知关闭 `occupancy=unknown(outcome-unknown)`。所有来源 `openocd`，不是 `sim:debug`。
- **与 COM19**：调试端点与串口端点分开登记，不自动合并；证据 `target.serialRelation={unified:false,note:...}`。Phase A 未打开/枚举串口。
- **CPU1**：只读日志里的 examination 结果（S2 为 failed），不 halt/读 CPU1；`dualCoreClaim:false`，不声称双核。

### 6.2 窗口（既有 `devices.state.recent.feedback`）

真实 Electron 44.12.2（Windows，隔离 `--user-data-dir`）读到既有设备摘要：

```text
[来源未验证] 20:51:20.830
[ocd] debug op=op-d4-run-1 · action=debug.run · phase=running · progress=0/1 · session=openocd-debug-1 · source=openocd
```

- `window.status:'ok'`、`operationIdVisible:true`、`showsOpenOcdDevice:true`、`showsOpenOcdFeedback:true`，截图 `window-d4-device-summary.png`。
- `[来源未验证]` 是既有客户端对 `feedback.source !== 'device'` 的标签；本单元不改 `client-src`，文本已带 `source=openocd`。这是已知可读性限制，不是“已验真机”。
- 既有 `maxWidth:52ch` 会截断长行；本单元把 `op=<id>` 放在 `[ocd] debug ` 之后，`op-d4-run-1` 在 52ch 内可见（用例断言 `indexOf(operationId) < 52`）。完整文本在 `d4-e2e.json.window.summaryText`。
- 固定的“操作者/当前动作/阶段/进度”行仍显示“未提供（批次 2）”，因为填它需要改 UI 契约；本批未改。
- 窗口 stderr 仍有隔离 profile 的 `[shell] userData 迁移失败（Failed to get 'appData' path）` 噪声；窗口仍正常显示摘要，但严格说不是干净 profile（与 D1 同类残余）。

### 6.3 隔离 dev MCP

- `scripts/debug-d4/dev-mcp-openocd.mjs`：stdio JSON-RPC，`serverInfo.name='skylight-debug-openocd-dev-mcp'`，`tools/list` 恰好 1 个 `debug` 工具，动作 `debug.openocd`；`tools/call` 经真实 Host `/rpc` 的 root+shell 身份。
- 原始请求/响应在 `d4-mcp-exchange.json`（devMcp **7 条**：initialize/tools/list/open/run/state/read/close，**没有 cancel**；cancel 只在单测/服务用例覆盖。hostRpc 若干 state/stats/devices.state）；无 token。
- 三处同一 `op-d4-run-1`：Host RPC 的 `debug.openocd state`（running）、dev MCP 的 run/state 响应、窗口摘要。`crossSurface={hostRpcVisible:true,mcpVisible:true,windowVisible:true}`。
- **B1/B2 e2e 证据**：`open.startup={waitedForExam:true,waitMs:124,connectionLogSettleMs:27,connectionLogsObserved:true}`；`open.startupLogOrder={examBeforeTargets:true,targetsBeforeExam:false,connectLogsLatched:true}`；`open.connectionEvidence={cpu0Examined:true,haltedDuringConnect:true,haltedPc:'0x42015a50',resetCause:{code:21,text:'USB UART reset'}}`。`open.runtime.logTail` 保留假工具 stderr 尾部供复核。
- **产品面不变**：`TOOLS` 12、`JSON.stringify(TOOLS)=11,791 B`、守卫 12,288 B、`ACTION_LIST` 41；`TOOL_NAMES` 不含 `debug`。第 13 个产品工具**未通过**。

---

## 7. 假 OpenOCD 与测试覆盖

假工具 `test/fixtures/debug-fake-openocd.mjs` 是**真实子进程 + 真实 127.0.0.1 TCP 监听**：

- 校验启动参数（缺 `-s`/三个 `-c`/`-f` 即退出 9），打印与真实构建同形的版本、`esp_usb_jtag: serial (<MAC>)`、`Listening on port <n> for tcl connections`、`bind 127.0.0.1:<port>`，**之后**（按 `FAKE_EXAMINE_DELAY_MS`）打印 CPU0 examination/CPU1 失败；`targets` 在 examination 后回包。连接期 halt/Reset cause 在 `targets` 时或之后打印。
- **忠实执行包装**：解析 `if {[catch {...} __skylight_err]} {...} else {...}`，按 Tcl 语义执行 `set __skylight_ret` 的变量替换；成功结果来自 `__skylight_err`，成功分支引用未定义的 `$__skylight_ret` 时返回 `can't read ...: no such variable`。因此旧 bug 会让假工具单测/e2e 变红（M27）。
- 模式：`normal/port-before-examine/late-connection-logs/slow/bind-fail/exit-before-port/no-port/no-examine/no-serial/no-connect-halt/version-mismatch/crash-on-open/hang-halt/late-halt/halt-error/reg-error/malformed-reg/oversize/no-shutdown/child`。
- Tcl 服务按 0x1A 分帧，解析适配器的 catch 包装，返回同样前缀；`shutdown` 正常退出（`no-shutdown/child` 故意不配合）。命令日志带 `examined=0/1`，用于断言 `targets` 没有早于 examination。

| 用例组 | 覆盖 | 结果 |
|---|---|---|
| 适配器 14 条 | 参数数组/`tcl_port 0` 非禁用/无会话零进程；open 端口/MAC/CPU0/CPU1/reset cause；probe halt→pc/ps/a1→resume；超时+晚到不污染；畸形/超长；端口占用/工具缺失/版本不符/未 examine/无 MAC/无端口；不配合 shutdown 的有界关闭；进程树与不误杀；`DebugSession.execute` 取消两次/close；Tcl 分帧；**B1 0/100/400 ms 启动顺序与超时**；**B2 300 ms 晚到日志与 settle 后 400 ms 持续扫描**；`crash-on-open`/`no-connect-halt` | 14/14 绿 |
| 服务 13 条 | F7 声明/公开面；三门槛；默认关闭零成本；open→state→run→read→close 同号/六轴/资源；probe 在途取消两次、target unknown 不写 idle；generation 不符不发 probe；工厂抛错/接口不完整；关闭超时隔离 `restart-host`；审计只 `runs.create` + 公开/项目令牌不可达；错误前缀；**N7 `no-connect-halt`/`crash-on-open`**；**N3 stranded 记录/stats/二次 open 拒绝** | 13/13 绿 |
| dev MCP 1 条 | 门禁/动作名/工具声明/产品面分离 | 1/1 绿 |
| D1 残余 1 条 | `adapterFactory` 抛错/返回不完整对象：无 busy 轴、Run unknown、sessions 0 | 1/1 绿 |
| 真 Tcl 1 条 | `test/debug-openocd-tcl-wrapper.test.mjs`：真 `tclsh` 执行生成的包装；成功/错误前缀；旧形状在全新解释器报 `no such variable` | 1/1 绿 |
| Windows 复跑 | 适配器 14 + 服务 13 + dev MCP 1 + 真 Tcl 1 在 Windows Node v24.15.0：29/29 绿，含 `taskkill /T` 孙进程回收 | 29/29 |

---

## 8. 负例与变异

### 8.1 证据负例（`negatives.json`）

42 条全部被 `evidence-checks.mjs` 拒绝，原件 `validation.json` 为 `ok:true`：

- 假工具冒充实机（`realDeviceVerified:true`、`realOpenOcdExecuted:true`、`boardConnected:true`）；
- 轴来源写成 `sim:debug`、模拟证据混入、串口/调试端点声称统一；
- 身份/端点/CPU1/双核声明不符；未 examine 却写 CPU0；**启动未等 examination（`startup.waitedForExam:false`）/`targets` 早于 examination**；
- **连接期 halt/Reset cause 丢失（B2）**；
- probe 未 resume；关闭后资源/pid/端口未回收；occupancy 写成 busy；关闭未 closed；
- operation id 在反馈/关闭摘要/跨面断裂；
- 窗口失败/无 operation id/无设备；
- 第 13 个产品工具、公开动作 42、dev MCP 两个工具/错误 server 名；
- 默认关闭却 enabled/有进程、dev MCP 未门禁；token 泄漏；
- 真工具执行了 `init`、版本不符、声称接板、脚本未哈希；MCP 交换丢 operation id/带 token。

### 8.2 生产实现变异（`mutations.json` / `mutations.txt`）

20/20 红，原件绿、恢复成功（`originalGreen:true`、`restored:true`、`allRed:true`）：

| 变异 | 破坏点 | 变红用例 |
|---|---|---|
| M8 probe-skips-resume | 不执行 resume | 适配器 probe 用例 |
| M9 command-timeout-has-no-terminal | 超时无终态 | 超时/晚到用例 |
| M10 tree-kill-only-direct-child | 只杀直接子进程 | 孙进程回收用例 |
| M11 gdb-port-not-disabled | `gdb_port 0` | 参数用例 |
| M12 tcl-port-hardcoded | 端口写死 6666 | open 端口解析用例 |
| M13 tool-version-not-enforced | 不核对版本 | 版本不符用例 |
| M14 malformed-response-accepted | 畸形响应当成功 | 畸形响应用例 |
| M15 simulated-identity-instead-of-mac | 身份写成 `sim:` | open 身份用例 |
| M16 gate-ignored-by-constructor | 构造参数绕过门禁 | 默认关闭/绕过用例 |
| M17 axes-marked-simulated | 轴来源 `sim:debug` | 六轴来源用例 |
| M18 target-unknown-close-writes-idle | 目标未知仍写 idle | cancel/close 用例 |
| M19 close-timeout-writes-idle | 隔离写 idle | 关闭超时用例 |
| M20 isolated-summary-loses-restart-marker | 去掉 `restartRequired` | 隔离摘要用例 |
| M21 sim-adapter-factory-failure-keeps-busy-axes | 不回滚 sim 轴 | D1 残余用例 |
| M22 startup-does-not-wait-exam | 启动不等 examination | B1 启动顺序用例 |
| M23 stop-log-scan-after-startup | 启动后停止扫描日志 | B2 settle 后日志用例 |
| M24 no-connection-log-settle | 不做连接期 settle | B2 300 ms 晚到用例 |
| M25 spawn-error-not-treated-as-exit | spawn error 不视为已退出 | N2 close 用例 |
| M26 stranded-adapter-record-dropped | 丢弃清理失败记录 | N3 stranded 用例 |
| M27 tcl-wrapper-success-reads-ret | 成功分支恢复 `$__skylight_ret` | 适配器 open + 真 tclsh 用例（actual 空字符串 vs `##SKYLIGHT-OK:value-42`） |

---

## 9. 全量测试与证据

| 项 | 结果 |
|---|---|
| 全量 `npm test`（WSL Node 24.15.0，`GIT_DIR`/`GIT_WORK_TREE` 指向同一 worktree） | **1931 总 / 1914 过 / 7 红 / 10 跳过**，352,740 ms，exit 1 |
| 已知 7 红（与基线同名） | `ensure-electron ×4`、`host-composition ×2`（其中一条仍为 `spawn udevadm ENOENT`）、`intermittent-tools ×1`；无新增红 |
| 新增用例 | **30/30 绿**（含本轮 Tcl 修复 +1；适配器 14、服务 13、dev MCP 1、D1 残余 1、真 Tcl 1） |
| 定向调试用例 | **59/59 绿**（D1/D2 原有 29 + D4 30；命令见下，8 个文件） |
| 受影响既有用例 | **58/58 绿**（device-actions/device-shell-entry/driver-contract/demo-driver/mcp-face） |
| 编码守卫 | **6/6 绿**（新文件已先 `git add`，按 index 取样本） |
| 证据校验 | `validation.json` `ok:true`、problems/warnings 空 |
| 负例 | **42/42 被拒**、`missed:[]` |
| 变异 | **20/20 红**、恢复成功 |
| 平台 | Windows Node v24.15.0 复跑 29/29；假工具/真子进程/真实 socket/真 tclsh |

证据索引（`deliverables/evidence/debug-d4/`，manifest 16 个文件）：

| 文件 | 内容 |
|---|---|
| `d4-e2e.json` / `d4-e2e.log` | 假工具 e2e：open/run/state/read/close、六轴、跨面同号、资源采样、默认关闭对照、公开面 |
| `d4-mcp-exchange.json` | dev MCP 原始 JSON-RPC 请求/响应 + 关键 Host RPC 体（脱敏，无 token） |
| `window-d4-device-summary.png` | 真实 Electron 窗口的既有设备摘要（含 `op-d4-run-1` 行） |
| `real-tool-check.json` | 真工具 `--version`、5 个脚本 SHA256；未执行清单 |
| `resource-sampling.json` / `port-process-sampling.ndjson` | open/run/close 逐样本 stats/pid/TCP；关闭后全 0 |
| `validation.json` / `negatives.json` | 证据自洽校验与 42 条负例 |
| `mutations.json` / `mutations.txt` | 20 条生产变异红证与输出尾巴（含 M27 Tcl 包装） |
| `npm-test.log` / `npm-test-summary.txt` | 全量 1931/1914/7/10 原始日志与摘要 |
| `targeted-tests.txt` / `encoding-guard.txt` | 定向 59/59、编码 6/6 |
| `windows-debug-tests.txt` | Windows Node 29/29（含孙进程回收与真 tclsh） |
| `sha256-manifest.json` | 证据目录逐文件 SHA256（复用 runtime-perf 清单格式） |

复跑命令：

```bash
cd /mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0

# 新增/定向（8 个文件，59 条）
node --test --test-isolation=none --test-timeout=30000 \
  test/debug-openocd-adapter.test.mjs test/debug-openocd-service.test.mjs \
  test/debug-dev-mcp-openocd.test.mjs test/debug-service.test.mjs \
  test/debug-session.test.mjs test/debug-process-adapter.test.mjs \
  test/debug-dev-mcp.test.mjs test/debug-openocd-tcl-wrapper.test.mjs

# e2e（Windows 口径，含真实 Electron 窗口；不接板）
"C:\Program Files\nodejs\node.exe" scripts/debug-d4/run-d4-e2e.mjs
node scripts/debug-d4/run-d4-e2e.mjs --no-window

# 采样/真工具只读/校验/负例/变异
node scripts/debug-d4/resource-sampling.mjs
node scripts/debug-d4/real-tool-check.mjs
node scripts/debug-d4/validate-evidence.mjs
node scripts/debug-d4/negatives.mjs
node scripts/debug-d4/run-mutations.mjs

# 证据清单
node scripts/runtime-perf/manifest.mjs --evidence deliverables/evidence/debug-d4 \
  --output deliverables/evidence/debug-d4/sha256-manifest.json

# 全量（WSL 需要同一 worktree 元数据）
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/debug-d0 \
GIT_WORK_TREE=$PWD npm test
```

---

## 10. 复评残余处置（本轮）

| 残余 | 处置 | 证据 |
|---|---|---|
| 1. `adapterFactory` 抛错留 busy 轴/Run running | `host/debug-service.js` 在工厂创建与会话创建两处 try/catch：`clearAxes` + `completeRun(unknown)` + 尽力关适配器；新增用例与变异 M21 | `test/debug-service.test.mjs` “N1 残余”；M21 红 |
| 2. `isolated` 后命令语义/恢复入口 | `DebugSession` 隔离摘要新增 `restartRequired:true`/`recovery:'restart-host'`；`#guardCommand` 先判 isolated；D4 服务在隔离态回 `device/outcome-unknown{restartRequired:true,recovery:'restart-host'}`，不冒充 `session/closed`；服务隔离用例 | `test/debug-openocd-service.test.mjs` 隔离用例；M20 红 |
| **B1 启动顺序** | 启动完成改为“版本 + Tcl 端口 + MAC + CPU0 examination”；假工具默认真实顺序；`port-before-examine` 0/100/400 ms 成功 + 超时失败；open 值 `startup` 字段 | `test/debug-openocd-adapter.test.mjs` B1 两条；M22 红；`d4-e2e.json.open.startup/startupLogOrder` |
| **B2 连接期日志** | 全生命周期增量扫描 + 证据锁存；`targets` 后有界 settle（默认 500 ms）；`late-connection-logs` 300 ms 与 settle 后 400 ms 两条用例；e2e `connectionEvidence` | 适配器 B2 两条；M23/M24 红；`d4-e2e.json.open.connectionEvidence` |
| **N2 spawn error close** | spawn 异步 `error` 写 `exitInfo`；`stats.processes` 不把无 pid 的失败 spawn 当活进程；`close().ok:true` 有用例断言 | 适配器“工具缺失”用例；M25 红 |
| **N3 open 失败清理** | 所有 open 失败路径检查 `closeAdapter`；失败进 `stranded`，`stats` 保留进程/监听/在途；后续 open 回 `device/busy{reason:'stranded-adapter'}` + `restartRequired` | 服务 N3 用例；M26 红 |
| **N7 模式覆盖** | 补 `crash-on-open`（适配器/服务）与 `no-connect-halt`（适配器/服务）用例 | 适配器 2 条、服务 2 条 |
| **N8 报告/证据** | devMcp 实为 7 条（无 cancel）；定向命令补 8 文件/59 条；写明 `shellActions()` 3→4；§5 注明 Host `/rpc` 监听不计入；`real-tool-check` 以 Windows Node 复跑 `platform:win32` | 本报告 §6.3/§9、`real-tool-check.json` |
| **Phase B Tcl 包装缺陷** | 成功分支改读 `$__skylight_err`；假工具解析并执行 catch/set 变量语义；新增真 tclsh 用例；M27 恢复旧分支必红 | §0B、`test/debug-openocd-tcl-wrapper.test.mjs`、`mutations.json` M27 |
| N11 文档措辞 | `U-调试专项-D1-D3-开发记录.md` §1/§8 补上 `U-调试专项-D0-可复用入口与缺口.md`，改为“调试专项文档/证据/脚本” | 本提交 diff |
| dev MCP/产品模拟门 home 隔离只校验非空 | 新增 `host/debug-gate.js`：要求非空、绝对路径、拒绝真实用户数据根（`os.userInfo().homedir`，不受 HOME/USERPROFILE 重定向影响）与 `~/.dsh`/`%APPDATA%\Skylight`/`%LOCALAPPDATA%\skylight`/`Programs\Skylight`；D1/D4 两个 dev MCP 与 `sim.debug` 产品门共用；单测覆盖真实根/相对路径 | `test/debug-service.test.mjs`、`test/debug-dev-mcp.test.mjs`、`test/debug-dev-mcp-openocd.test.mjs` |
| 窗口来源标签/截断 | 报告写明 `[来源未验证]` 是既有客户端对非 `device` 来源的标签，文本带 `source=openocd`；`op=<id>` 置于短前缀后，52ch 内可见；完整文本在证据；未改 `client-src` | §6.2、`d4-e2e.json.window`、截图 |

---

## 11. 未验 / 残余（不改变 Phase A 结论）

1. **真实 S3 e2e 未通过/未重跑**：Phase B 第一次真实尝试在 `open` 的第一条 Tcl 命令上失败（`can't read "__skylight_ret": no such variable`，见 `deliverables/U-调试专项-S3-真实端到端.md` §4）。本轮已修复该包装缺陷并用真 tclsh + 假工具红证，但**未接板、未重跑 Phase B**；重跑等定点复核后由 Phase B worker 执行。真实工具只做了 `--version` 与脚本哈希。
2. **CPU1 未定**：S2 为 `Unexpected OCD_ID=00000000` / `Examination failed`；本适配器不 examine/halt/读 CPU1，`dualCoreClaim:false`。不声称双核。
3. **连接 reset/halt 与 Reset cause 未归因**：S2 见 `Reset cause (21) - (USB UART reset)` 与 CPU0 halted；本适配器在 open 记录 `haltedDuringConnect`/`haltedPc`/`resetCause`，但归因于 OpenOCD 还是前序 USB reset 仍未证明；不承诺无扰。
4. **真实 Tcl 端口/日志顺序**：B1/B2 已按 OpenOCD 源码顺序（`server_init` 先于 `init`，examination 在 `init` 内）在假工具上验证：启动等版本+端口+MAC+examination，连接期日志持续锁存并在 `targets` 后有界 settle。真实 OpenOCD 的 `tcl connections` 文本、examination 与 `targets` 的实际时序仍需 Phase B 用真实日志确认；若端口格式不同，open 会按 `tcl-port-timeout` 失败（不会误连）。
5. **真实 Tcl 错误语义**：catch 包装依赖 Tcl server 返回脚本结果；假工具证明适配器侧，未在真实 ESP-IDF OpenOCD 构建上验证。
6. **Windows 树回收**：用 `taskkill /T`，未用 Job Object；若真实工具在优雅退出时留下脱离的孙进程，父 pid 已消失时无法再按树定位（已知残余）。假工具 tree 模式保持父进程存活，覆盖了 `taskkill /T` 路径。
7. **Host 硬崩溃孤儿**：正常 `host.shutdown` 经 `dispose` 关闭；Host 进程被强杀时没有 supervisor/对账表，可能留下 OpenOCD。Phase B 必须只回收确认归属的 pid，不按映像名扫。
8. **未 probe 就 close 的目标状态**：clean close 不 resume；若连接本身导致 halt，关闭后目标可能仍 halted。服务写 `cpu=unknown(debug-closed)`、`occupancy=idle`（Host 不再占用），并在 open 证据记录连接期 halt；Phase B 若要保业务运行，应在 close 前跑一次 probe（会 resume）。
9. **探针租约/目标仲裁**：只有“一个 Host 同时一个真实会话/进程”的本地限制；没有跨 Host/跨工具的探针独占，也没有 `serial.flash` 与 debug 的资源仲裁。
10. **审计/日志**：只有既有 `runs.create`；没有逐动作 debug 审计；没有 `source:"debug"` 日志/流，调试证据在文件里。
11. **性能预算**：未测真实 OpenOCD 整树内存/CPU、GPU 私有提交、首屏 DOM；未改原六场景。模拟/假工具的进程与端口已采样，不等于真实工具预算。
12. **产品 MCP 第 13 工具/公开动作**：未通过；`TOOLS` 12/11,791 B/12,288 B、`ACTION_LIST` 41 保持。dev MCP 是测试工具。
13. **测试专用接缝**：`SKYLIGHT_OPENOCD_PREFIX_ARGS` 只用于假工具 e2e；生产不设。若被误设，仍受调试门与数组长度限制，但报告不把它当公开能力。
14. **窗口 profile**：隔离临时 profile 的 `userData 迁移失败` 噪声仍在；窗口证据可复核但不是用户日常 profile。
15. **e2e 的板级脚本目录**：假工具 e2e 用临时空 `board/esp32s3-builtin.cfg` 通过存在性检查；真实脚本哈希只在 `real-tool-check.json`，两者不可混淆。
16. **N1 隔离根**：只拒绝“精确等于真实根”，`<真实 home>/some-subdir` 仍可启用；未做 `realpath`/前缀包含判定。Phase B 前若要求更强隔离，需另行收紧。
17. **N4 Windows 父进程先退的树**：`taskkill /T` 只在父 pid 仍存活时可靠；父进程优雅退出后留下的脱离孙进程无法再按树定位，未用 Job Object。
18. **N5 `status` 绕过 `DebugSession` 在途统计**：run 前的 `targets` 链路复核是服务直接调适配器，不在 `DebugSession` 的单在途/取消统计内；关闭与 status 并发或 status 期间 cancel 存在小窗口。Phase A 只读/短暂，Phase B 可考虑把它纳入会话命令。
19. **N6 回环严格性**：适配器只连 `127.0.0.1` 且参数有 `bindto 127.0.0.1`；e2e 只证明该端口可连/关闭后拒绝，未做 OS 级“只有回环监听”的证明。

---

## 12. Phase B 真实 e2e runbook（评审通过后由协调方派工）

> 本轮**不执行**。以下只作为可执行清单与安全边界；任何一步出现与预期不符即停止并报告，不盲目重试。

### 12.1 前置条件

- 协调方书面授权 S3 物理设备与串口/探针独占；确认没有其他 Host/OpenOCD/烧录占用同一探针；COM19 串口在 OpenOCD 前关闭（S1/S2 做法），结束后重开并确认接收机 `RX ready`。
- 真工具路径/版本/SHA256 与 §3 一致；5 个脚本哈希一致；`scripts/debug-d4/real-tool-check.mjs` 复跑通过。
- 隔离根为绝对路径且不是真实用户数据根；显式三条门；稳定版 Host/安装目录/真实用户数据不参与。
- 接受连接可能 reset/halt、CPU1 可能 examination 失败；不承诺无扰；不执行 reset/flash/load/内存写/断点/eFuse。

### 12.2 启动与调用

```powershell
$env:SKYLIGHT_HOME = 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0\.d4-e2e'  # 示例：绝对隔离目录
$env:SKYLIGHT_DEBUG_OPENOCD = '1'
$env:SKYLIGHT_OPENOCD_PATH = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe'
# 不要设 SKYLIGHT_OPENOCD_PREFIX_ARGS（那是假工具 e2e 的测试接缝）
"C:\Program Files\nodejs\node.exe" app/main.mjs --shell=never
```

```powershell
# 另一个终端（同一隔离 home）：dev-only MCP
"C:\Program Files\nodejs\node.exe" scripts/debug-d4/dev-mcp-openocd.mjs
```

经 dev MCP 或 Host `/rpc`（root token + `client.kind:'shell'`）依次：

1. `debug.openocd {command:'open', projectKey:<项目>}`，operation id `op-d4-real-open`。预期：`esp_usb_jtag: serial (CC:68:C7:8D:B4:0C)`、CPU0 `Examination succeed`、`targets` 含 `esp32s3.cpu0`；记录 CPU1 examination、连接期 `Target halted`/`Reset cause`；deviceId `esp32s3:<MAC>`、端点 locator `usb-jtag://303A:1001/<MAC>`。
2. `state`：只读摘要；确认六轴 source=`openocd`、occupancy busy。
3. `run`，operation id `op-d4-real-run`：预期 `halt`→`pc/ps/a1`→`resume`；记录寄存器、`resumed:true`；窗口/摘要出现同号 `[ocd] debug op=...`；串口捕获到 `RX ready`/业务恢复。
4. `state`/`read`：同号、进度游标。
5. `close`，operation id `op-d4-real-close`：预期 `closed:true`、`stats` 全 0、pid 不存在、原 `tclPort` 拒绝连接；串口重开成功、接收机在线；否则按隔离态处理。

### 12.3 预期与停止条件

- **预期**：open 等到版本/Tcl 端口/MAC/CPU0 `Examination succeed` 后才连接并 `targets`；一个 OpenOCD 进程、一个回环 Tcl 监听、`gdb/telnet disabled`；CPU0 可读 PC/PS/A1 并 resume；`targets` 之后 500 ms 内的 `Target halted`/`Reset cause` 被记录；close 后零残留；串口继续工作。
- **立即停止**：工具版本/哈希不符；15 s 内没有 CPU0 examination（`cpu0-not-examined`）；日志里出现非 `127.0.0.1` 监听；CPU1 意外状态被误报；连接造成非预期 reset/业务中断；close 超时/进程不退出；open 失败且清理失败（`stats.stranded>0`，需要重启 Host）；串口/业务未恢复；出现多个 OpenOCD 进程。
- **CPU1**：若 examination 失败，按 S2 记录“未定”，不 halt/读 CPU1、不声称双核、不 reset CPU1。

### 12.4 回滚

1. 若 Host 仍活：`debug.openocd {command:'close'}`；确认 stats 全 0、pid 不存在、端口拒绝连接。
2. 若 close 超时/隔离：先停新请求，重启 Host；只按记录 pid 回收自己 spawn 的进程树（Windows `taskkill /PID <pid> /T /F`），不按映像名扫、不动其他工具。
3. 关闭 Host、移除调试 env；不需要数据迁移（调试证据只在内存摘要与证据文件，无新落盘格式）。
4. 重开 COM19 串口，确认接收机 `RX ready`；若目标仍 halted（连接期 halt 且未 resume），按 owner 的恢复办法人工复位，不静默 reset。
5. 完全移除：删 `host/driver-catalog.js` 的 `debugOpenOcdDriver` 一行、`app/services.mjs` 的 `createOpenOcdDebugService` 装配与 `dispose` 一行、`host/device-actions.js` 的循环里 `debugOpenocd` 一项，以及新增文件/脚本；稳定版不受影响。

---

## 13. 隔离与零改动自证

- 未进入/连接稳定版 Host；未读写 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`%LOCALAPPDATA%\Programs\Skylight`、真实 `~/.dsh`；未覆盖安装。
- 未动 G030、真实串口/探针、驱动、注册表、PATH；未烧录/擦除；未枚举 USB/COM。
- 未操作 `seasnake`/`wrasse`/`packaging`/`stable-install` 工作区、main 或其他工作区；未 `git worktree add/prune/remove`；未 push/PR/合入。
- e2e/采样/测试只在 `os.tmpdir()` 下建临时根并删除；只 kill 本进程 spawn 的 Host/dev MCP/Electron/假工具；真实工具只执行 `--version`。
- 公开面：`TOOLS` 12、11,791 B、守卫 12,288 B、`ACTION_LIST` 41；**壳可见名 +1**（`debug.openocd`，`dispatcher.shellActions()` 3→4，与 D1 的 `sim.debug` 同类，不是公开动作）；`client-src/`、`mcp/`、`shell/`、`host/protocol.js`、`host/mcp-face.js`、`host/host-audit.js`、`host/log-archive.js`、`host/operation-result.js`、`host/session-registry.js` 零 diff。
- **Host `/rpc` 监听口径**：服务 stats 的 listeners/processes 只统计调试服务/OpenOCD；Host 自身的 `/rpc`/`/health` 监听与 Host 进程始终存在（dev MCP/窗口/证据都靠它），所以“0 监听”不是 OS 级零监听。
- 本报告提交后工作区干净；证据 `.log` 已 `git add -f`，manifest 覆盖 16 个证据文件。
