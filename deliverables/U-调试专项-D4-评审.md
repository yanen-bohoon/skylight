# U-调试专项 D4 Phase A 独立评审

- **评审对象**：分支 `yanen-bohoon/debug-d0` @ `db01251`（`feat(debug-d4): real OpenOCD adapter, fake-tool Phase A evidence`）；基线 `e6a44a4`（D1–D3 复评 🟢）。
- **工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`（评审前 `git status --porcelain` 为空）。
- **评审范围**：`git show db01251` 的 D4 代码/测试/脚本/证据/报告；D1/D2 共用部分只复核回归。
- **评审方式**：逐文件读实现与测试；`git show`/`git diff` 核对提交范围；独立复跑定向/Windows/全量/编码/变异/负例/校验；Windows Node 复跑完整假工具 e2e（含真实 Electron 窗口）；独立构造门禁、端口解析、日志洪峰、真实启动顺序、晚到连接日志、spawn 失败、Run 收尾等探针；独立重算证据 SHA256 与真工具/脚本哈希。
- **边界**：未接板、未打开 COM19、未运行真实 OpenOCD `init/examine/reset/halt/resume/shutdown`；真工具只执行 `--version` 与只读 SHA256；未改产品代码、驱动、注册表、PATH、稳定版/安装/真实用户数据；只提交本评审报告。**Phase A 假工具通过 ≠ 实机通过。**

---

## 0. 结论

**🔴 需返工。** Phase A 的假工具闭环、冻结面、测试/变异/负例/证据大部分可以复现，但适配器把“日志里出现 Tcl 端口 + 版本”当作启动完成，且启动完成后不再扫描日志；按真实 OpenOCD 的固定启动顺序（`server_init` 先于 `init`，`targets` 是 `COMMAND_ANY`，examination 在 `init` 内完成），Phase B 的首个真实 `open` 会在 CPU0 examination 完成前发送 `targets` 并判 `cpu0-not-examined`，连接期的 halt/Reset cause 也可能漏记。假工具把 examination/halt/reset 全部打印在监听端口之前，正好遮住了这两条真实路径。

---

## 1. 阻塞问题

### B1　启动完成条件早于真实 OpenOCD 的 CPU0 examination，真实 `open` 会提前失败并杀进程

- **位置**：`host/debug-openocd-adapter.js:435-445`（解析到 `Listening on port ... for tcl connections` 且版本行已出现就 `finishStartup({ok:true})`）；`:717-740`（立刻 `connectTcl`、发送 `targets`、调用 `scanEvidenceOrFailure`）；`:671-684`（`cpu0Examined=false` 即 `device/target-absent{cpu0-not-examined}` 并 `closeNow()`）。测试替身：`test/fixtures/debug-fake-openocd.mjs:70-78` 先打印 serial/examination/halt/reset，`:188-192` 最后才 `server.listen` 并打印 Tcl 端口。
- **触发场景**：用真实 ESP-IDF OpenOCD（`-c 'tcl_port 0' -c 'bindto 127.0.0.1' -f board/esp32s3-builtin.cfg`）执行 `debug.openocd {command:'open'}`。
- **依据与实际结果**：
  - OpenOCD 的 `openocd_thread` 先 `server_init`（Tcl/Telnet 监听）后 `command_run_line("init")`（`src/openocd.c`）；`tcl_server.c` 在连接线程里直接 `command_run_line`，没有全局锁；`targets` 命令是 `COMMAND_ANY`（`src/target/target.c`），而 `all_targets` 在 `target_init`/examination 之前已由 config 脚本创建。标准 ESP32-S3 日志也是 `Listening on port 6666 for tcl connections` 先于 `[esp32s3.cpu0] Examination succeed`。
  - 我用独立假工具按真实顺序复现：版本/serial 先打印，Tcl 端口先打印，`targets` 立即回包，examination 延迟 100/400ms。适配器 `open` 结果：
    - delay 0ms → `ok:true`；
    - delay 100ms → `device/target-absent` / `cpu0-not-examined`；
    - delay 400ms → `device/target-absent` / `cpu0-not-examined`。
    失败路径确实回收了进程（`close().ok:true`），但真实 Phase B 的第一次 open 就会失败。
  - 当前假工具的 normal 模式把 examination 放在 `server.listen` 之前，因此 20 条 D4 用例和 e2e 都不可能暴露这条路径。
- **为什么阻塞**：报告把 Phase B 的预期写成“`open` 成功、CPU0 `Examination succeed`、记录 halt/Reset cause”；但代码在真实工具上大概率先失败。是否“必然”取决于 `targets` 是否恰好被 init 阻塞，当前代码没有任何等待/重试保护，不能把一次接板当成验证手段。Phase A 的假工具证据本身有效，但“可进入 Phase B”的结论不成立。
- **最小修复**：把启动完成条件从“版本 + Tcl 端口”改为“版本 + Tcl 端口 + MAC + `[esp32s3.cpu0] Examination succeed`”（可在 `onOutput`/`scanLogs` 里满足后再 `finishStartup`），或在连接后对 `targets`/日志做有界轮询直到 examination 证据出现；超时仍按 `tcl-port-timeout`/`cpu0-not-examined` 失败并清理。假工具新增 `port-before-examine` 模式（端口先出现、examination 延迟），新增一条“等待后成功、超时后失败”的用例。

### B2　启动完成后不再扫描日志，连接期 `Target halted`/`Reset cause`/CPU1 examination 可能永远丢失

- **位置**：`host/debug-openocd-adapter.js:419-425`（`onOutput` 只在 `startPromise !== null && startPromise.resolve !== null` 时 `scanLogs()`）；`:406-417`（`finishStartup` 成功后把 `startPromise.resolve` 置 null，之后所有输出只进有界尾巴、不再解析）；`:736`（`openImpl` 只在 `targets` 返回后调用一次 `scanEvidenceOrFailure()`）；`:386-404`（`scanLogs` 每次从当前 256 KiB 尾巴重算 `cpu0Examined`）。
- **触发场景**：真实 OpenOCD 在 `targets` 回包之后才打印 `Target halted, PC=...`、`Reset cause (21) - (USB UART reset)`、CPU1 examination 结果（S2 日志里这些行就出现在 `targets`/gdb server 阶段）。
- **实际结果**：独立假工具按“端口先出现 → `targets` 在 examination 后回包 → halt/reset 延迟 300ms 打印”运行：`open` 返回 `ok:true`，但 `haltedDuringConnect:false`、`haltedPc:null`、`resetCause:null`；再等 800ms 后 `adapter.diagnostics().evidence` 仍然是 `resetCause:null`/`haltedDuringConnect:false`。也就是说后续日志进了尾巴但没有被解析。
- **为什么阻塞**：报告和 Phase B 的安全判断依赖“本次连接是否造成 reset/halt”和 `Reset cause`。当前适配器会在真实板上把“连接造成 halt/reset”记成“没有”，六轴 `cpu` 也可能从 `halted` 变成 `unknown(cpu-state-not-observed)`；这正好是设计 v1.0/v1.1 要求如实标记的副作用，不能在 Phase B 才靠人肉从原始日志补。假工具把这三行放在监听之前，e2e/单测因此全绿。
- **最小修复**：让 `scanLogs` 在适配器生命周期内持续运行（每次 stdout/stderr 数据都解析；尾巴已有界，成本可控），并把 `cpu0Examined`、`serial`、`haltedDuringConnect`、`haltedPc` 改为“一旦观测到就保持”的锁存；或至少在 `open` 返回前做一次有界 settle 扫描。假工具新增 `late-connection-logs` 模式，用例断言 `haltedDuringConnect/resetCause` 在延迟打印后仍被捕获。

---

## 2. 非阻塞问题/风险

### N1　隔离根只做“精确等于真实根”判定，不检查子目录/符号链接

- **位置**：`host/debug-gate.js:57-66`（`realUserDataRoots` 与 `resolve(declared)` 做 `samePath` 精确比较）。
- **实测**：`SKYLIGHT_DEBUG_OPENOCD=1`、`SKYLIGHT_HOME=<userInfo().homedir>/some-subdir`、`SKYLIGHT_OPENOCD_PATH=<绝对 node>` → `debugOpenOcdEnabled` 为 `true`；`<home>/.dsh`、`<home>`、`<home>/Documents/..`、相对路径均被拒绝。
- **风险**：`SKYLIGHT_HOME` 仍是真实用户目录的子目录，代码注释也写明“最低门槛，不是文件系统取证”。若目标真是“不写真实用户数据”，应再加 `realpath` + 前缀包含判定；若只要求“不是根”，当前实现符合报告口径。**不阻塞**。

### N2　spawn 失败后 `close()` 返回 `process-kill-timeout`，服务会误报“需要重启 Host”

- **位置**：`host/debug-openocd-adapter.js:484-490`（`child.once('error')` 只 `finishStartup`，不写 `exitInfo`）；`:859-882`（`child !== null && exitInfo === null` → `waitForExit(0)` → `forceKill()` 在 `pid` 非整数时返回 false → `{ok:false, reason:'process-kill-timeout'}`）；服务 `host/debug-openocd-service.js:436-447` 把 close false 映射为 `open-failed-cleanup-failed` + `restartRequired:true`。
- **实测**：`createOpenOcdAdapter({command:'/no/such/openocd'})` 的 `open` 正确返回 `device/unsupported{tool-missing}`，但随后 `close()` 返回 `ok:false, reason:'process-kill-timeout'`，`stats().processes` 为 0（并没有真实进程）。
- **风险**：产品路径的 `existsSync(toolPath)` 预检挡住了“路径不存在”，但工具在预检后被删、权限错误（EACCES）或损坏 exe 的 spawn error 会走到这里，服务会把“工具启动失败”误报成“清理失败、需重启 Host”。建议把 `child.pid` 不存在或 `child.exitCode !== null` 视为已退出，或在 `error` 事件写 `exitInfo`；补一条 `close().ok===true` 的断言。**不阻塞 Phase A**。

### N3　`open` 的多条失败路径忽略 `closeAdapter` 结果，清理失败时适配器被丢弃且不再计入 stats

- **位置**：`host/debug-openocd-service.js:451-474`（open 证据无效/登记失败）、`:486-504`（control/run 失败）、`:523-534`（session 创建失败）都只 `await closeAdapter(adapter)` 后 `opening = null`，不检查 `closed.ok`；只有 `:436-447` 一处检查。
- **风险**：若 `adapter.close()` 返回 `ok:false`（终止失败），进程可能仍在，但 `opening` 已置 null、没有 session 记录，`stats()` 会显示 0 个进程；随后重试 `open` 可能再起一个进程。Phase A 假工具不会触发；Phase B 应把清理失败统一映射为 `restartRequired` 并保留可观测记录/引用。**不阻塞**。

### N4　Windows 进程树只验证了“父进程仍活着”的孙进程，父进程先退的树未覆盖

- **位置**：`host/debug-openocd-adapter.js:345-373`（Windows `taskkill /PID /T /F`，POSIX 进程组）；夹具 `test/fixtures/debug-fake-openocd.mjs:81-89` 的 `child` 模式让父进程保持运行，`:200` 的 `unref` 也只说明父进程退出后孙进程可独立存活；报告 §11.6 已承认“父 pid 已不存在时无法再按树定位”。
- **风险**：真实 OpenOCD/包装脚本若优雅退出但留下脱离的孙进程，`taskkill /T` 找不到；未用 Job Object。**Phase A 已知残余**，Phase B 必须观察并记录；当前测试不能证明完整树保证。

### N5　`runProbe` 的 `status` 请求绕过 `DebugSession` 在途统计，取消/代次检查存在小窗口

- **位置**：`host/debug-openocd-service.js:582-593`（先直接 `record.adapter.request({method:'status'})`，再 `requireControl` 和 `session.execute`）。
- **风险**：
  - `close` 与 `status` 并发时，`session.close()` 看不到这条在途请求（`summary.command` 仍为 null）；`adapter.close()` 会排在 status 之后，状态清理顺序依赖适配器队列。
  - 客户端在 status 期间 `cancel` 会得到 `{cancelled:false, reason:'no-command'}`；随后 probe 仍会启动。
  - 代次不匹配的 `run` 也会先发一次只读 `targets`，然后才回 `device/stale`（单测只断言“没有发 probe”，没有断言没有 status）。
  这些都是只读/短暂窗口，Phase A 不阻塞；真实适配器可考虑把 status 纳入 session 的命令状态，或先 `requireControl` 再发 status。

### N6　监听地址仍是“参数正确”而非“OS 实测只有回环”

- **位置**：`scripts/debug-d4/resource-sampling.mjs:27-32`（只探测一个 Tcl 端口能否连接）；`host/debug-openocd-adapter.js:65-72`（只保证 argv 有 `bindto 127.0.0.1`）。
- **风险**：假工具在 `127.0.0.1` 监听，e2e 只证明“这个 Tcl 端口可连/关闭后拒绝”，不能证明真实 OpenOCD 没有在非回环地址额外监听。报告 §11.4 已写“严格性未在日志证明”，Phase B runbook 也把“非 127.0.0.1 监听”列为停止条件；Phase A 可接受，但别把当前采样读成 OS 级保证。

### N7　假工具模式/测试覆盖有缺口

- **位置**：`test/fixtures/debug-fake-openocd.mjs` 定义了 `slow`、`exit-before-port`、`crash-on-open`、`hang-halt`、`halt-error`、`reg-error`、`no-connect-halt` 等模式，但 `test/debug-openocd-*.test.mjs` 未选择它们；D4 没有“进程在 probe 中断链/崩溃”的适配器级用例（D2 假进程有类似覆盖），也没有 `no-connect-halt` 下 `cpu=unknown` 的服务用例。报告 §7 只列模式清单，没有声称全部被用例覆盖，**不阻塞**；Phase B 前可补 `crash-on-open`/`no-connect-halt` 两条，成本低。

### N8　报告与证据的几处事实性不一致（非阻塞）

1. `deliverables/U-调试专项-D4-真实OpenOCD适配器.md:209` 写 `d4-mcp-exchange.json` 的 `devMcp 8 条：initialize/tools/list/open/run/state/cancel/read/close`。实际提交文件是 **7 条**：`initialize`、`tools/list`、`open`、`run`、`state`、`read`、`close`，**没有 cancel**（cancel 只在单测/服务用例覆盖）。三面同号仍成立。
2. 同报告 `:309-311` 的“新增/定向”复跑命令只列了 `debug-openocd-adapter`、`debug-openocd-service`、`debug-dev-mcp-openocd`、`debug-service` 四个文件（31 条），但报告`§0.5`/`§9` 的 49/49 还包含 `test/debug-session.test.mjs`（8）、`test/debug-process-adapter.test.mjs`（9）、`test/debug-dev-mcp.test.mjs`（1）。按报告命令复跑得不到 49；`targeted-tests.txt` 本身是 49 条且我复跑通过。
3. 报告说“未新增公开动作”，这是 `ACTION_LIST` 意义；`debug.openocd` 使 `dispatcher.shellActions()` 从 3 个变 4 个（`test/device-actions.test.mjs:74`、`test/device-shell-entry.test.mjs:247`）。与 D1 的 `sim.debug` 同类，不是公开动作，但应像 D1 评审 N13 那样写明“壳可见名 +1”。
4. 报告 §5 的“默认关闭/无会话 0 进程 0 监听”是 `debug.openocd` 服务 stats 口径；Host 自身的 `/rpc` 监听和 Host 进程仍存在（e2e disabled Host 也通过 `/rpc` 查询）。数字本身可复现，但表头容易读成 OS 级零监听。
5. `real-tool-check.json` 的 `platform` 是 `linux`、`command` 是 `/mnt/c/Espressif/...`（WSL 互操作执行 Windows exe 的 `--version`），报告 §3 表用 `C:\Espressif\...` 展示同一文件。哈希/版本一致，不影响“只读 --version”；只是证据的平台口径应写清。

---

## 3. 已执行核对

### 3.1 冻结面与提交范围

| 核对 | 方法 | 结果 |
|---|---|---|
| `TOOLS` 12、`JSON.stringify(TOOLS)=11,791 B`、守卫 12,288 B、`ACTION_LIST` 41 | 独立 import `host/mcp-face.js`/`host/protocol.js` + `Buffer.byteLength` | ✅ 12 / 11,791 B / 12,288 / 41 |
| `test/mcp-face.test.mjs`、`host/protocol.js`、`host/mcp-face.js`、`host/actions.js`、`host/session-registry.js`、`host/log-archive.js`、`host/host-audit.js`、`host/operation-result.js`、`client-src/`、`client.js`、`mcp/`、`shell/`、`package.json`、`.gitattributes` | `git diff e6a44a4 db01251 -- <paths>` | ✅ 全部零 diff |
| 未新增 `SESSION_KINDS`、日志 `source:"debug"`、审计 debug 词汇、`debug/` 错误族 | `git diff` + `rg` 扫 `host/`、`client-src/`、`mcp/`、`shell/` | ✅ 新代码错误码只出现 `device/*`/`session/*`；无 `debug/`；`source:'debug'` 只出现在既有 `devices.state.recent.feedback` 投影（D1 已有），不是日志 source |
| `debug.openocd` F7 声明 | 读 `host/drivers/debug-openocd.js:68-109`；`DRIVER_REGISTRY` | ✅ `action:null`、`entries:['shell']`、`requires:{humanTerminalInput:true}`、`mcp:null`、`front:null`；`actionRowFor` null；不在 `TOOLS` |
| 与 `sim.debug` 互斥 | `debugOpenOcdGateProblem` 在 `SKYLIGHT_DEBUG_SIM=1` 时返回拒绝 | ✅ 实跑：两者同开 → `debug.openocd` disabled；`sim.debug` 启用 |
| 三条门 | 独立 `debugOpenOcdEnabled` 探针（详见 §3.2） | ✅ 缺 flag/缺 home/空值/相对路径/真实 home/`~/.dsh`/`home\..`/相对工具路径/双开全部拒绝；tmp 绝对根 + 绝对工具路径启用 |
| 壳可见名 | `test/device-actions.test.mjs:74` 精确名单 | ⚠️ `shellActions()` 3→4（`debug.openocd`），非 `ACTION_LIST`；报告未单列（见 N8.3） |
| 默认关闭零资源 | 单测 + e2e disabled Host | ✅ `stats.enabled:false`，`sessions/timers/listeners/processes/pending` 全 0，`open` 回 `device/unsupported{debug-openocd-disabled}`，`devices:[]`，dev MCP exit 2 |

### 3.2 测试复跑

| 命令 | 结果 |
|---|---|
| `node --test --test-isolation=none --test-timeout=30000 test/debug-openocd-adapter.test.mjs test/debug-openocd-service.test.mjs test/debug-dev-mcp-openocd.test.mjs test/debug-service.test.mjs test/debug-session.test.mjs test/debug-process-adapter.test.mjs test/debug-dev-mcp.test.mjs`（WSL Node v24.15.0） | **49/49 pass**（7,845.9ms），与 `targeted-tests.txt` 的 49 条一致 |
| `'/mnt/c/Program Files/nodejs/node.exe' --test --test-isolation=none --test-timeout=30000 test/debug-openocd-adapter.test.mjs test/debug-openocd-service.test.mjs test/debug-dev-mcp-openocd.test.mjs`（Windows Node v24.15.0） | **19/19 pass**（9,636.5ms），含 `taskkill /T` 孙进程用例 |
| 全量：`GIT_DIR=<worktree> GIT_WORK_TREE=$PWD npm test`（WSL Node） | **1921 tests / 1904 pass / 7 fail / 10 skipped**，365,573.8ms，exit 1；7 红与 D1 基线 `npm-test-summary.txt` 同名：`ensure-electron ×4`（版本/安装 4 条）、`host-composition ×2`、`intermittent-tools ×1`；无新增红 |
| `GIT_DIR=<worktree> GIT_WORK_TREE=$PWD node --test test/encoding.test.mjs` | **6/6 pass**（46,594.5ms） |
| `node scripts/debug-d4/run-mutations.mjs` | **originalGreen:true / restored:true / allRed:true / 14/14 red**（M8–M21 均 exit 1；逐条读 `from/to`，都是生产实现改动，不是改断言） |
| `node scripts/debug-d4/negatives.mjs` + `node scripts/debug-d4/validate-evidence.mjs` | **37/37 被拒、missed:[]、originalGreen:true**；原件 `validation.json` `ok:true`、problems/warnings 空 |

### 3.3 Windows 假工具 e2e（独立复跑，含真实 Electron）

- 命令：`'/mnt/c/Program Files/nodejs/node.exe' scripts/debug-d4/run-d4-e2e.mjs`（未加 `--no-window`；隔离临时 `SKYLIGHT_HOME`，假工具为真实子进程 + 真实 `127.0.0.1` socket）。
- 结果：`fakePass:true`、`error` 无；`crossSurface={operationId:'op-d4-run-1', hostRpcVisible:true, mcpVisible:true, windowVisible:true}`；`window.status:'ok'`、`window.operationIdVisible:true`、`showsOpenOcdDevice:true`、`showsOpenOcdFeedback:true`；关闭后 `sessions/timers/listeners/processes/pending` 全 0、`pidAliveAfterClose:false`、`tcpPortAfterClose:'ECONNREFUSED'`；disabled Host `stats.enabled:false` 全 0、`devices:[]`、dev MCP exit 2；两个 Host exit 0。
- committed `window-d4-device-summary.png` 已用图片查看：真实 Electron 窗口，既有设备摘要显示 `ESP32-S3 CC:68:C7:8D:B4:0C`、`已暂停`、六轴 `source=openocd`、`[ocd] debug op=op-d4-run-1 · action=debug.run · phase=run...`；52ch 截断发生在 progress 之后，operation id 在截断前可见。复跑截图与文本一致。
- 复跑后已把 `deliverables/evidence/debug-d4/` 还原到 HEAD；工作区仍干净。

### 3.4 独立探针

| 探针 | 结果 |
|---|---|
| 门禁（WSL + Windows Node） | 真实 home、home 大写（Windows）、`home/.dsh`、`home/Documents/..`、相对 home、空 home、缺 flag、相对工具路径、sim/openocd 双开 → 全部拒绝；tmp 绝对根 + 绝对工具路径 → 启用；`home/some-subdir` 仍启用（N1） |
| 端口解析（自造假工具，非作者夹具） | `port 0` / `65536` / `99999999999999999999` / `12ab` → `device/outcome-unknown{tcl-port-timeout}`；正常端口 → `ok:true`；两条端口行 → 取第一条并连接失败（错误关闭，不误连）；日志写 `0.0.0.0` 仍只连 `127.0.0.1` |
| 1 MiB 日志洪峰 | 有界尾巴 262,144 字符、`stderrOmittedChars:786,478`，open 超时失败，close 后 processes/timers/listeners/pending 0 |
| **真实顺序假工具（B1）** | 端口先打印、examination/`targets` 延迟 100/400ms：`open` → `device/target-absent{cpu0-not-examined}`；延迟 0ms 才成功 |
| **晚到连接日志（B2）** | examination 在 `targets` 回包前、halt/Reset cause 在其后 300ms：`open ok`，但 `haltedDuringConnect:false`、`resetCause:null`；800ms 后 `diagnostics().evidence` 仍为空 |
| spawn 失败（N2） | `open` 回 `device/unsupported{tool-missing}`，`close` 回 `{ok:false, reason:'process-kill-timeout'}`，`stats.processes` 0 |
| Run 收尾 | 正常 open→run→close：`listRuns` 由 `running` → `stopped`；`hang-resume` 在途 close：`targetState unknown`、`occupancy unknown`、run `unknown` |
| 端口/进程采样 | committed `port-process-sampling.ndjson` 12 条：open-idle `1/0/1/1/0`、run `1/1/{1,2}/1/1`、closed `0/0/0/0/0`、pid gone、TCP `ECONNREFUSED`；`resource-sampling.json` verdict 7 项 true |

### 3.5 证据与真工具

- `sha256-manifest.json` 16 条逐文件重算：**16/16 哈希与字节数一致**；16 条全部 `git cat-file -e HEAD:...` 成功；`git ls-files deliverables/evidence/debug-d4/` 17 个（16 证据 + manifest），无 `.gitignore` 遗漏。
- 真工具：`sha256sum` 独立复核 `openocd.exe` = `46ffe44c...d14d878`、4,131,328 B；5 个脚本哈希/字节数与 `real-tool-check.json` 一致；复跑 `scripts/debug-d4/real-tool-check.mjs` 只执行 `--version`，`executed:['--version']`、`notExecuted` 含 init/examine/reset/halt/resume/shutdown/read_memory/load/flash、`boardConnected:false`，版本匹配。**未运行真实 init/examine。**
- `d4-mcp-exchange.json`：devMcp 7 条（无 cancel，见 N8.1）、hostRpc 6 条；无 `x-skylight-token`/token/bearer/authorization；`op-d4-run-1` 贯穿 run/state/read/close 摘要与窗口文本。`d4-e2e.json` 的 `fakeTool.kind='fake-openocd'`、`realOpenOcdExecuted:false`、`boardConnected:false`、`realDeviceVerified:false`、`fakePass:true`；`validation.json` `ok:true`。
- 报告 §3 与证据一致：工具版本、路径、5 脚本、`--version`、`boardConnected:false`；`npm-test` 1921/1904/7/10、定向 49、Windows 19、编码 6、变异 14、负例 37 均可复跑。

### 3.6 隔离与 git 状态

- 评审前后 `git status --porcelain` 为空；HEAD `db01251`；分支 `yanen-bohoon/debug-d0` 无 upstream；`git log --merges e6a44a4..db01251` 无输出；`git worktree list` 只有到达时既有的 5 个 worktree，未见本批新增。
- e2e/采样/测试使用 `os.tmpdir()` 临时根与重定向 HOME/APPDATA/LOCALAPPDATA/TEMP；未进入稳定版 Host/安装/真实用户数据；未打开 COM19、未接板、未运行真实 OpenOCD 控制命令；未改驱动/注册表/PATH/G030。
- 全量测试前检查任务管理器：无 `skylight.exe`/`electron.exe`；测试后无 Electron/Skylight 残留（`tasklist` 仅其余会话的 node.exe，未杀）。

---

## 4. 未核对 / 无法核对

1. **真实 OpenOCD 运行期**：未执行 `init/examine/reset/halt/resume/shutdown/read_memory/load/flash`，未接探针/板；真实 Tcl 端口日志格式、**日志顺序**、真实 Tcl 错误语义、`targets` 表格式、真实 `resumed` 语义均未在真工具上验证。B1/B2 是基于 OpenOCD 源码/标准日志顺序 + 假工具复现的结论，真实板上仍需 Phase B 验证修复。
2. **S3 实机 e2e**：未做 Phase B；CPU1 仍为 S2 的 `Unexpected OCD_ID=0`/未定；连接期的 reset/halt 与 Reset cause 21 归因未证明；不能承诺无扰。
3. **Windows 进程树**：只验证了假工具父进程存活时的 `taskkill /T` 孙进程；父进程先退/脱离孙进程、Job Object、Host 硬崩溃孤儿未验（报告 §11.6/§11.7 已承认）。
4. **真实资源预算**：假工具 1 进程/1 Tcl 监听的采样不等于真实 OpenOCD 整树内存/CPU；GPU/首屏/整树预算未测。
5. **探针租约/跨 Host 仲裁**：未实现/未验；同一物理板被两个 Host 或烧录/串口同时占用时的行为未测。
6. **稳定版/真实用户数据/驱动/注册表/PATH**：未进入、未读写、未修改；本报告只依据 git/脚本/进程采样和操作边界，不是全机取证。
7. **窗口路径**：我复跑了一次完整 Windows Electron e2e 并通过；committed 截图与文本已查看，但只有一次复跑，未做多分辨率/DPI/稳定 profile 验证。

---

## 5. 复评口径

- Phase A 的假工具切片（F7 壳入口、默认关闭、设备/端点/Run、真实子进程 + 真实 socket、取消/超时/畸形/超长/关闭、窗口/MCP/证据）本身可以复现，未发现会让冻结面漂移或让普通 `/rpc`/项目令牌/CLI/产品 MCP 可达 `debug.openocd` 的缺陷。
- 但“可进入 Phase B”不能成立：B1 会让真实 `open` 在 examination 前失败，B2 会让连接期 halt/Reset cause 漏记。建议先按 B1/B2 的最小修复改启动/日志生命周期，补 `port-before-examine` 与 `late-connection-logs` 两条假工具用例，再复评；非阻塞项 N1–N8 可在 Phase B 前/后处理。
- 本轮只提交本文件；未改产品代码、证据、驱动或稳定版；评审提交 HEAD 由 worker_done 报回。

---

## 附：本次评审使用的独立探针位置

- 所有临时探针/复跑输出在 `/tmp/review-d4/`（不在仓库）：`fake-real-order.mjs`、`fake-late-haltlog.mjs`、`fake-port.mjs`、`fake-flood.mjs`、`hold-open.mjs`、`rerun/`。
- 仓库内未留下探针、变异备份（`.mutbak`）或复跑证据改动；`deliverables/evidence/debug-d4/` 已还原到 HEAD。

---

# 复评（返工后，HEAD `274dc26`）

- **复评对象**：`274dc26`（`fix(debug-d4): real startup order and connection-log latching`）；上一版为本评审 `a854a57`，被审实现提交 `db01251`。
- **工作区**：评审前 `git status --porcelain` 为空；到达时只剩 `negatives.json`/`validation.json` 的 `generatedAt` 两处生成物差异，已按协调方说明恢复到 HEAD；manifest 16/16 与 HEAD 一致。
- **复评方式**：读 `git diff db01251..274dc26` 与完整上下文；独立复跑定向/Windows/全量/编码/变异/负例/校验；Windows Node 复跑完整假工具 e2e（真实 Electron 窗口）；独立构造 B1/B2、spawn 失败、settle 失败窗口、Run/设备轴等探针；独立重算 manifest。
- **边界不变**：未接板、未运行真实 OpenOCD `init/examine/reset/halt/resume/shutdown`，真工具只执行 `--version`/哈希；未改产品代码、驱动、稳定版；只提交评审文档。

## 一、结论

**🟢 可进入 Phase B。** 上一轮 B1/B2 与 N2/N3/N7/N8 均已关闭，回归结果与作者报告一致；剩余 1 项**非阻断**的新残余（settle 窗口内工具/链路死亡时 `open` 仍可能成功）建议在 Phase B 前顺手修掉，另有 N1/N4/N5/N6 等既有残余留给 Phase B 记录。

## 二、B1/B2 与 N2/N3/N7/N8 核对

### B1 启动顺序

- **代码**：`host/debug-openocd-adapter.js:471-484` 的启动完成条件已改为“`tclPort` + `toolVersion` + `serial` + `cpu0Examined` 四条都到”；满足前不 connect、不发 `targets`（`openImpl` 在 `:837-880`）。启动超时按 `tcl-port-timeout` / `identity-missing` / `cpu0-not-examined` 分类（`:490-522`）。
- **假工具顺序**：`test/fixtures/debug-fake-openocd.mjs:87-97` 的 `scheduleExamination` 在 `server.listen`（`:215-220`）之后按 `FAKE_EXAMINE_DELAY_MS` 打印 examination；`targets` 处理器等待 `examinedPromise`（`:143-165`）。默认 normal 已经是“Tcl 端口先于 examination”，不再是上一版的“全部日志先于 listen”。
- **用例**：`test/debug-openocd-adapter.test.mjs` 新增 `port-before-examine` 的 0/100/400ms 成功用例与 150ms 期限/1000ms examination 的超时用例；断言 `targets` 日志在 `Examination succeed` 之后（`examined=1`），超时回 `device/target-absent{cpu0-not-examined}` 并清理。定向 58/58、Windows 28/28 均绿。
- **独立探针**（不依赖作者夹具，`/tmp/review-d4/fake-real-order.mjs`：端口先、examination 延迟、`targets` 立即回包）：延迟 0/100/400ms 均 `ok:true`，`waitMs=98/153/459`，`halted/resetCause` 正常捕获；日志证明 `targets` 在 examination 之后。与上一轮同一探针的 `cpu0-not-examined` 失败形成对照，确认修复有效。
- **失败清理**：超时/无 MAC/未 examine 的用例都断言 `close().ok:true`、进程/计时器归零；独立端口洪峰/缺工具探针仍正常清理。

### B2 连接期日志

- **代码**：`host/debug-openocd-adapter.js:401-425` 的 `applyLogText` 对整个生命周期每个 stdout/stderr 块增量解析（4 KiB carry），`serial/cpu0Examined/cpu1Examination/haltedDuringConnect/haltedPc/resetCause/toolVersion` 均锁存；`:445-452` 不再只在启动阶段扫描；`:773-812` 在 `targets` 后做有界 `connectionLogSettleMs`（默认 500ms，halt+Reset cause 齐即提前结束）；`:870-904` 把 settle 结果与连接证据写入 open 值。
- **用例**：`late-connection-logs` 300ms + settle 700ms 捕获；settle 100ms、日志 400ms 的第二条用例证明 open 之后仍持续扫描并锁存；`crash-on-open`/`no-connect-halt` 覆盖。Windows 28/28 绿。
- **独立探针**（`/tmp/review-d4b/fake-late-halt2.mjs`，先 examination、targets 后 300/400ms 打印 halt/reset）：300ms/settle 700 → `open ok`，`haltedDuringConnect:true`、`haltedPc:0x42015a50`、`resetCause:{code:21,...}`；400ms/settle 100 → `open ok` 但 open 值 `halted:false`（本用例的预期，settle 未覆盖），900ms 后 `diagnostics().evidence` 已锁存 `halted:true/resetCause 21/haltedPc`。服务层用默认 500ms + 300ms 日志独立探针：`open ok`、`axes.cpu=halted`、`occupancy=busy`、`connectionEvidence` 完整；`no-connect-halt` 服务用例 `cpu=unknown(cpu-state-not-observed)`，不伪造。
- **e2e 证据**：`d4-e2e.json.open.startup={waitedForExam:true,waitMs:124,connectionLogSettleMs:27,connectionLogsObserved:true}`；`startupLogOrder={examBeforeTargets:true,targetsBeforeExam:false,connectLogsLatched:true}`；`connectionEvidence={cpu0Examined:true,cpu1Examination:'failed',haltedDuringConnect:true,haltedPc:'0x42015a50',resetCause:{code:21,text:'USB UART reset'}}`；`axes.cpu='halted'`；`logTail` 保留完整假工具顺序。

### N2/N3/N7/N8

- **N2**：`host/debug-openocd-adapter.js:541-549` 在 spawn 的异步 `error` 事件写 `exitInfo`；`:222-226` 的 `stats.processes` 不再把无 pid 的 child 当活进程。独立探针：不存在路径 `open → device/unsupported{tool-missing}`，`close → {ok:true, closed:true}`，`stats.processes=0`；作者用例断言一致。
- **N3**：`host/debug-openocd-service.js:375-405` 的 `cleanupOrStrand`/`openFailure` 覆盖所有 open 失败路径；清理失败进 `stranded`，`stats()` 的 `processes/listeners/pending/timers` 仍计入（`:851-873`），第二次 open 回 `device/busy{reason:'stranded-adapter',restartRequired:true}`（`:415-424`）；`dispose` 关闭 stranded（`:876-883`）。服务用例独立通过。
- **N7**：`crash-on-open` 适配器/服务用例、`no-connect-halt` 适配器/服务用例均新增并通过；Windows 28/28 包含。
- **N8**：报告已订正 devMcp 实际 7 条（无 cancel）、定向 7 文件/58 条、`shellActions()` 3→4（`ACTION_LIST` 仍 41）、Host 自身 `/rpc` 不计入服务 stats、`real-tool-check.json` 为 Windows 口径 `platform:'win32'`、`command:'C:\\Espressif\\...'`；证据 `d4-mcp-exchange.json` 实际 devMcp 7 条、`real-tool-check.json` 为 win32；均与报告一致。

## 三、回归与证据复跑

| 项 | 独立复跑结果 |
|---|---|
| 定向 7 文件 | **58/58 pass**（12,322.1ms），与 `targeted-tests.txt` 一致 |
| Windows Node 3 文件 | **28/28 pass**（17,802.6ms），含 `taskkill /T` 孙进程用例 |
| 全量 `npm test`（WSL Node v24.15.0，`GIT_DIR`/`GIT_WORK_TREE` 同一 worktree） | **1930 tests / 1913 pass / 7 fail / 10 skipped**（389,504.5ms，exit 1）；7 红与基线同名：`ensure-electron ×4`、`host-composition ×2`、`intermittent-tools ×1`；无新增红 |
| 编码守卫（同上 GIT_DIR） | **6/6 pass**（52,144.1ms） |
| 变异 `run-mutations.mjs` | `originalGreen:true`、`restored:true`、`allRed:true`，**19/19 红**（M8–M26；逐条读 `from/to`，均改生产实现，不是改断言） |
| 负例 `negatives.mjs` + 校验 | **42/42 被拒**、`missed:[]`、`originalGreen:true`；原件 `validation.json` `ok:true`、problems/warnings 空 |
| Windows 假工具 e2e（真实 Electron，未加 `--no-window`） | `fakePass:true`；`crossSurface={operationId:'op-d4-run-1',hostRpcVisible:true,mcpVisible:true,windowVisible:true}`；`window.status:'ok'`、`operationIdVisible:true`；关闭后 `sessions/timers/listeners/processes/pending/stranded` 全 0、`pidAliveAfterClose:false`、`tcpPortAfterClose:'ECONNREFUSED'`；disabled Host `enabled:false` 全 0、`devices:[]`、dev MCP exit 2；两个 Host exit 0 |
| 证据 manifest | 16/16 文件 SHA256/字节数独立重算一致；16 条全部在 HEAD；`git ls-files` 17（16 证据 + manifest），工作区干净 |
| 真工具只读 | Windows Node 复跑：`platform:'win32'`、`C:\Espressif\...\openocd.exe`、`available:true`、`executed:['--version']`、`boardConnected:false`、5 脚本 SHA256 与 `real-tool-check.json` 一致；未执行 init/examine |
| 冻结面 | `TOOLS=12`、`JSON.stringify(TOOLS)=11,791 B`、守卫 12,288 B、`ACTION_LIST=41`；`test/mcp-face.test.mjs`、`host/protocol.js`、`host/mcp-face.js`、`host/actions.js`、`host/session-registry.js`、`host/log-archive.js`、`host/host-audit.js`、`host/operation-result.js`、`client-src/`、`client.js`、`mcp/`、`shell/`、`package.json`、`.gitattributes` 均零 diff；`debug.openocd` 仍 `action:null`/`entries:['shell']`/`mcp:null`/`front:null`，`shellActions()` 3→4（非公开动作） |
| 隔离/git | 评审前后工作区干净；HEAD `274dc26`；无 upstream、`git log --merges db01251..HEAD` 为空；未见新增 worktree；未接板、未改驱动/注册表/串口/稳定版；e2e/测试使用临时 `SKYLIGHT_HOME` 并还原证据 |

## 四、剩余非阻断/风险

1. **R1（新残余，建议 Phase B 前修）**：`waitConnectionLogs`（`host/debug-openocd-adapter.js:773-812`）不检查 `failed/exitInfo/linkFailed`；如果工具在 `targets` 回包后、settle 结束前退出或 Tcl 链路断开，`openImpl` 仍会在 `:870-880` 用已有的 cpu0/serial 证据返回 `ok:true`。我用独立假工具复现：进程在 settle 中退出 → `open ok:true`、`stats.failed:true`、`processes:0`；链路断开 → `open ok:true`、`linkFailed:'tcl-link-closed'`。服务层会把死工具登记为在线设备（`stats.sessions:1`、`processes:0`），下一次 `run` 才回 `tool-crashed`。它不造成目标控制/资源泄漏（close 可收尾），但违反“open 成功即工具可用”；最小修复是在 settle 的 `tick/finish` 与 open 返回前检查 `failed !== null || exitInfo !== null || linkFailed !== null`，回 `device/outcome-unknown{tool-crashed|tcl-link-closed}` 并清理，补 `crash-during-settle`/`link-drop-settle` 用例。**非阻断**（常规假工具/Phase A 不触发，后续命令会失败并停止）。
2. **R2（既有口径）**：settle 默认 500ms；若真实 OpenOCD 的 `Target halted`/`Reset cause` 在 500ms 后才到，适配器会持续锁存到 `diagnostics`，但服务 `open` 已用当时的 `openValue.haltedDuringConnect` 写六轴（`host/debug-openocd-service.js:515-519`），因此 open 快照可能仍是 `cpu=unknown`。这是保守的“未知”，不是伪造；Phase B 已把 500ms 窗口写进预期（报告 §12.3），若真实日志更慢需记录并调整窗口。**非阻断**。
3. **R3（诊断语义）**：`applyLogText` 全生命周期锁存 `haltedDuringConnect`（`host/debug-openocd-adapter.js:414-420`），后续 `probe` 的 `halt` 日志也会命中；service 的 `record.evidence` 在 open 时冻结，所以用户可见的 open 证据不受影响，但 `adapter.diagnostics().evidence` 在 run 之后可能把 probe halt 说成 connection halt。建议按 `opened` 前后分段或改名为 `haltObserved`；**非阻断**。
4. **既有 N1/N4/N5/N6**：门禁只精确拒绝真实根（子目录/符号链接仍可通过，`host/debug-gate.js:57-66`）、Windows 父进程先退的孙进程/Job Object、`runProbe` 的 `status` 请求绕过 `DebugSession` 在途统计、监听地址仅参数保证——均未在本轮改变；报告 §0A/§11 已列为 Phase B 记录。**非阻断**。
5. **小项**：启动超时在“版本缺失但端口/MAC/examination 都有”时会归 `cpu0-not-examined`（`host/debug-openocd-adapter.js:490-522`），真实工具版本行正常时不可达；MAC 若被真实工具打成小写，适配器 open 值 `deviceId` 与服务 `normalizeMac` 的大写比较可能触发 `identity-invalid`（S2 实测为大写）。**非阻断**，Phase B 记录。

## 五、未核对 / 无法核对

1. **真实 OpenOCD / 实机 Phase B**：未接板、未执行 `init/examine/reset/halt/resume/shutdown`；B1/B2 只在假工具上验证。真实 Tcl 端口日志格式/顺序、真实 Tcl 错误语义、真实 `targets` 输出、真实 halt/reset 时延仍由 Phase B 确认。
2. **S3 实机 e2e**：未做；CPU1 仍为 S2 `Unexpected OCD_ID=0`/未定；连接 reset/halt 与 Reset cause 21 归因未证明；不能承诺无扰。
3. **Windows 树/孤儿**：父进程先退的孙进程、Job Object、Host 硬崩溃孤儿未验；真实资源（整树内存/CPU、GPU/首屏）未测。
4. **探针租约/跨 Host 仲裁**：未实现/未验；稳定版/真实用户数据/驱动/注册表/PATH 未进入、未修改（依据脚本与操作边界，不是全机取证）。
5. **窗口**：独立复跑一次完整 Windows Electron e2e 通过，截图与文本已看；未做多分辨率/DPI/长期 profile 验证。

## 六、提交

本轮只追加本“复评”节到 `deliverables/U-调试专项-D4-评审.md`；未改产品代码、证据、驱动或稳定版；评审提交 HEAD 由 worker_done 报回。

---

# 修复复评（Tcl 包装缺陷，HEAD `775eb65`）

- **复核对象**：`775eb65`（`chore(debug-d4): refresh validation and evidence manifest`，含 `c535d3d` 成功分支修复、`c83123b` 证据对齐、`775eb65` manifest 刷新）；上一版复评 HEAD 为 `0bde9c0`。工作区干净。
- **复核边界**：只做本任务要求的定点复核；`0bde9c0..775eb65` 里还包含 Phase B 尝试/证据提交（`b629361`/`594d414`）与 `run-s3-phase-b.mjs`，本轮**不重新展开 Phase B**，只在 diff 层面检查产品/冻结面。未接板、未运行真实 OpenOCD `init/examine/reset` 或 Phase B。

## 一、结论

**🟢 修复成立，可让 Phase B worker 用同一 runbook 重跑真实 S3 e2e。** `tclScriptFor` 成功分支已改读 `$__skylight_err`，真 `tclsh.exe` 执行用例、假工具包装语义、M27 生产变异红证和全部回归均通过；无新增阻塞项。

## 二、Tcl 包装修复核对

1. **代码形状（要求 1）**：`host/debug-openocd-adapter.js:50-54` 的生成脚本为
   `if {[catch {<command>} __skylight_err]} {set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"} else {set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"}`。
   成功/错误分支都读 `$__skylight_err`；成功分支**不再**读 `$__skylight_ret`。全文件 `rg` 后，生产代码里只有注释和测试中的旧形状字符串提到 `$__skylight_ret`，生成分支无此变量。`git diff 0bde9c0..775eb65 -- host/debug-openocd-adapter.js` 只有这段字符串 + 注释（5 行）。
2. **真实 tclsh 执行（要求 2）**：`test/debug-openocd-tcl-wrapper.test.mjs:19-28` 查找 `C:\Espressif\tools\idf-git\2.44.0\mingw64\bin\tclsh.exe`（WSL 为 `/mnt/c/...`），`:31-43` 用 `spawnSync` 把脚本从 stdin 交给真 `tclsh`，`:46-70` 断言：
   - 成功分支输出 `##SKYLIGHT-OK:value-42`；
   - 错误分支输出 `##SKYLIGHT-ERR:boom`；
   - 硬编码旧形状在**全新解释器**里 stderr 含 `no such variable`/`__skylight_ret`，且不产生成功前缀。
   我单独在 WSL Node 与 Windows Node 各跑一次：均 **1/1 pass、skipped 0**（不是字符串断言；旧形状确实被执行并报错）。`targeted-tests.txt`/`windows-debug-tests.txt` 也记录该用例 pass、skipped 0。
3. **假工具不再只正则取内层命令**：`test/fixtures/debug-fake-openocd.mjs:136-190` 的 `parseWrapper` 解析 `if {[catch ...]}` 两个分支，`evaluateSet` 执行 `set __skylight_ret "<pattern>"` 的变量替换；未定义变量按 Tcl 语义返回 `can't read "...": no such variable`。`:234-258` 先执行内层命令，再按成功/失败选分支、求值、写回带前缀的响应。旧 bug 会让假工具单测/e2e 变红（而不是被正则吞掉）。
4. **M27 生产变异**：`scripts/debug-d4/run-mutations.mjs:233-239` 把成功分支从 `${TCL_OK}$__skylight_err` 恢复为 `${TCL_OK}$__skylight_ret`，测试集含适配器用例与真 tclsh 用例。独立复跑 **20/20 全红、originalGreen/restored true**；M27 的失败列表包含多个适配器 open/probe 用例，输出尾巴包含 wrapper 用例 `actual:'' vs expected:'##SKYLIGHT-OK:value-42'`，是生产行为改动，不是改断言/标签。

## 三、回归与差异

| 项 | 独立复跑结果 |
|---|---|
| 定向 8 文件 | **59/59 pass**（12,456ms，skipped 0） |
| Windows Node 4 文件 | **29/29 pass**（17,550ms，skipped 0） |
| 全量 `npm test`（WSL Node v24.15.0） | **1931 tests / 1914 pass / 7 fail / 10 skipped**（381,221ms，exit 1）；7 红仍为基线同名 `ensure-electron ×4`、`host-composition ×2`、`intermittent-tools ×1`；日志第 228 行显示 Tcl wrapper 用例 pass |
| 编码守卫 | **6/6 pass**（64,058ms） |
| 变异 | **20/20 红**、恢复成功；M27 red，见上 |
| 负例/校验 | **42/42 被拒**、`missed:[]`、`originalGreen:true`；`validation.json` `ok:true`、problems/warnings 空 |
| Windows 假工具 e2e（真实 Electron） | `fakePass:true`；`crossSurface={operationId:'op-d4-run-1',hostRpcVisible:true,mcpVisible:true,windowVisible:true}`；`window.status:'ok'`、`operationIdVisible:true`；关闭后 `sessions/timers/listeners/processes/pending/stranded` 全 0、`pidAliveAfterClose:false`、`tcpPortAfterClose:'ECONNREFUSED'`；disabled Host `enabled:false` 全 0、dev MCP exit 2、两个 Host exit 0；`open.startup`/`connectionEvidence`/`startupLogOrder` 与上一轮 B1/B2 证据一致 |
| 证据 manifest | 16/16 哈希/字节数独立重算一致；16 条全部在 HEAD；`git ls-files` 17 |
| 产品/冻结面 diff | `host/debug-openocd-adapter.js` 仅 wrapper 5 行；`app/services.mjs`、`host/driver-catalog.js`、`host/debug-openocd-service.js`、`host/debug-service.js`、`host/device-actions.js`、`host/protocol.js`、`host/mcp-face.js`、`host/actions.js`、`host/session-registry.js`、`host/log-archive.js`、`host/host-audit.js`、`host/operation-result.js`、`client-src/`、`client.js`、`mcp/`、`shell/`、`package.json`、`.gitattributes` 均零 diff；`TOOLS=12`、`11,791 B`、`ACTION_LIST=41` 不变 |
| 隔离 | 未接板、未运行真实 OpenOCD 控制命令、未改驱动/注册表/串口/稳定版；评审前后工作区干净；`HEAD=775eb65`；无 upstream/merge |

`0bde9c0..775eb65` 还新增了 Phase B 报告/证据与 `scripts/debug-d4/run-s3-phase-b.mjs`；这些**不是产品面**，本轮按任务边界未复核其内容，只确认它们没有改动 Host/客户端/协议冻结文件。

## 四、剩余风险（非阻断）

1. **真 tclsh 用例在找不到 tclsh 的环境会 skip**；本机路径存在，WSL/Windows 均实跑 pass、skipped 0。若换机运行，仍由假工具的包装语义与 M27 兜底，但证据里应如实写 skip，不能把它当“真 Tcl 已验证”。
2. **假工具的包装执行是 Tcl 子集实现**（只覆盖本包装的 `catch` 结果变量与简单 `$name`/`${name}` 替换），不是完整 Tcl；真实 `tclsh` 用例是语义权威。若未来包装形状变化，假工具会返回 invalid 并让测试红，属于有意的耦合，不是产品缺陷。
3. **上一轮复评的既有残余未变**：R1（settle 窗口内工具/链路死亡时 `open` 仍可能返回成功，建议 Phase B 前修）、R2（连接日志晚于 500ms settle 时服务 open 快照可能仍为 unknown）、R3（后续 probe halt 可能被锁存为 connection halt）、N1/N4/N5/N6（门禁子目录/父先退孙进程/status 在途统计/监听地址仅参数保证）。本轮 Tcl 修复不涉及这些。
4. **真实 OpenOCD/Phase B 未重跑**：本轮的验证是“真 tclsh + 忠实执行包装的假工具 + 假工具 e2e”，不是实机；Phase B 首次真实 open 的 `can't read "__skylight_ret"` 修复仍需 Phase B worker 用同一 runbook 复跑确认。
5. **Phase B 现场证据/报告本轮未复核**（任务边界），且 `s3-e2e.json` 等属于失败/停止现场，不能当成修复后通过证据；重跑后的新证据才是判据。

## 五、提交

本轮只追加本“修复复评”节到 `deliverables/U-调试专项-D4-评审.md`；未改产品代码、证据、驱动或稳定版；评审提交 HEAD 由 worker_done 报回。
