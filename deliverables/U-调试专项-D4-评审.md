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
