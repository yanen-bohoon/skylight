# 调试专项 S3：ESP32-S3 真实端到端（Phase B：OpenOCD → Host → dev MCP → 窗口）

- **日期**：2026-12-18。
- **分支/基线**：`yanen-bohoon/debug-d0`，产品代码 HEAD `0bde9c0`（D4 Phase A 复评 🟢，本线未改产品代码）；本报告/证据/测试脚本的提交 HEAD 由 worker_done 报回。
- **工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`。
- **性质**：真实 S3 端到端（真实 ESP-IDF OpenOCD + 真实 USB-JTAG 探针/板 + 隔离 Host + dev MCP + 真实 Electron 窗口）。**一次尝试**；在第一个真实 Tcl 控制命令处暴露产品缺陷后按停止条件停止，未重试、未绕过、未用模拟/串口输出替代 JTAG。未改产品代码、驱动、注册表、PATH、稳定版/安装/真实用户数据/G030。
- **一句话结论**：真实 OpenOCD 已启动并与 S3 建立 USB-JTAG/Tcl 控制链路（启动门要求版本 + Tcl 端口 + MAC + CPU0 `Examination succeed` 后才连接），但 `debug.openocd open` 在第一条 Tcl 命令（`targets`）上失败：适配器 `tclScriptFor()` 的成功分支读取了从未定义的 `__skylight_ret`，真实 OpenOCD 返回 `can't read "__skylight_ret": no such variable`。e2e **未通过**（未执行 state/run/read/close，未开窗口，无三面同号）；已清理 Host/OpenOCD/临时根并重开 COM19，接收机 `RX ready` ×3；修复前不再次接板。

---

## 0. 结论摘要

1. **前置全部通过**：PnP（COM19/MI_00 `usbser`、MI_02 `WINUSB`/`oem37.inf`/libwdi、composite `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C`，仅 1 个 303A:1001 设备）；无其他 openocd/electron/skylight；真工具版本/字节/SHA256/5 脚本一致；三条隔离门成立；COM19 在 OpenOCD 前可独占打开并已关闭。
2. **真实链路已建立（推断级）**：真实 OpenOCD 进程启动，适配器解析出版本、Tcl 端口、MAC `CC:68:C7:8D:B4:0C` 与 `[esp32s3.cpu0] Examination succeed` 后才连接 Tcl 并发 `targets`；失败响应由真实 OpenOCD Tcl server 返回。**限制**：open 失败路径不暴露适配器原始日志，因此“CPU0 examination succeeded”是依据 `host/debug-openocd-adapter.js:472-483` 启动门与 `:846-851` 连接顺序的代码路径推断，不是本次落盘的 OpenOCD 原始日志行。
3. **产品缺陷（阻塞 e2e）**：`host/debug-openocd-adapter.js:51` 的 Tcl catch 封装在成功分支写 `"##SKYLIGHT-OK:$__skylight_ret"`；Tcl 的 `catch script resultVar` 把成功结果写入 `__skylight_err`，从不创建 `__skylight_ret`，于是真实 OpenOCD 在成功执行 `targets` 后抛 `can't read "__skylight_ret": no such variable`，适配器按 `tcl-unexpected-response` 废弃连接并清理。最小修复是把成功分支改为 `$__skylight_err`（未在本轮修改）。
4. **假工具为何全绿**：`test/fixtures/debug-fake-openocd.mjs:145` 用正则从脚本中提取 `catch {…}` 内的命令并直接回写预设前缀，不执行 Tcl；`test/debug-openocd-adapter.test.mjs:429-435` 只断言脚本包含固定前缀。定向 7 文件 **58/58 通过**（本轮复跑，`targeted-tests.txt`），正好证明假工具掩盖了这条真实路径。
5. **停止与回滚**：open 失败后立即停止；Host `host.shutdown` 被接受并 exit 0；OpenOCD 进程 0（未按映像名扫、未杀未知进程）；dev MCP SIGTERM 退出；临时隔离根已删除；COM19 重开成功，12 秒内 `RX ready` ×3、无 boot log、无断开；PnP 复核 COM19/composite/MI_02 全部 OK；最终复核无 openocd/electron/skylight、无 3333/4444/6666 监听。
6. **未发生/未验证**：`state`/`run`（halt→pc/ps/a1→resume）/`read`/`close` 未执行；无窗口、无截图、无三面同号；无 Tcl 端口关闭验证（open 未成功，端口未被服务暴露）；连接期是否 reset/halt 未观测（串口按 runbook 关闭，且无原始日志）；CPU1 本轮未观测，S2 的 `Unexpected OCD_ID=0` 仍“未定”，不声称双核；不承诺无扰。
7. **标记（仅按实际）**：`realOpenOcdExecuted:true`（真实工具确实启动、init/examination、执行了 Tcl `targets` 封装；**未执行 halt/resume**）；`boardConnected:true`（依据启动门推断，见 §5）；`realDeviceVerified:false`；`fakeToolUsed:false`。raw `s3-e2e.json` 的 flags 由运行器按“完整 e2e 成功才置真”写出，派生评估见 `derived-assessment.json`。
8. **下一步**：先按评审流程修 `tclScriptFor` 成功分支，并让假工具/单测真正执行 Tcl 封装（或引入最小 Tcl 求值断言），再派 Phase B 复跑；复跑前不需要改驱动/工具/串口方案。

---

## 1. 前置检查（全部通过才继续）

| 项 | 实测 | 结果 |
|---|---|---|
| COM19 | `USB\VID_303A&PID_1001&MI_00\7&2A87C208&0&0000`，`Status=OK`、`Present=True`、`Problem=CM_PROB_NONE`、`Service=usbser`、`InfPath=usbser.inf` | ✅ |
| composite | `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C`，`Status=OK`、`Service=usbccgp`；**仅 1 个** 303A:1001 composite | ✅ |
| MI_02 JTAG | `Status=OK`、`Service=WinUSB`、`InfPath=oem37.inf`、`Provider=libwdi`、`DriverVersion=6.1.7600.16386`、`Problem=CM_PROB_NONE` | ✅ 未改驱动/注册表 |
| 进程 | `openocd`/`electron`/`skylight` 均 0；3333/4444/6666 无监听 | ✅ 未杀任何进程 |
| 真工具 | `C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe`；4,131,328 B；SHA256 `46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878`；`--version` 匹配 `v0.12.0-esp32-20240318`；5 脚本 SHA256 全一致 | ✅ |
| 隔离门 | `SKYLIGHT_DEBUG_OPENOCD=1`；`SKYLIGHT_HOME=C:\Users\Administrator\AppData\Local\Temp\skylight-s3-phase-b-gC7oLV`（绝对、非真实用户根）；`SKYLIGHT_OPENOCD_PATH` 绝对；`SKYLIGHT_OPENOCD_SCRIPTS` 显式；**未设** `SKYLIGHT_OPENOCD_PREFIX_ARGS`/`SKYLIGHT_DEBUG_SIM`；`debugOpenOcdGateProblem()` 返回 `null` | ✅ |
| 串口前置 | COM19 打开成功（`# OPEN` attempt=1），捕获 `RX ready` ×2，无 boot log，`# END` 正常；随后关闭，OpenOCD 期间不持有 | ✅ |
| 稳定版/其他 | 无稳定版 Skylight/Electron Host；未进入安装/真实用户数据；未操作 G030/其他工作区 | ✅ |

原始：`pnp-preflight.txt`、`processes-preflight.txt`、`real-tool-check.json`、`s3-e2e.json.preflight`。

---

## 2. 环境与命令

```powershell
# 工作区与产品基线（未改产品代码）
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0   # HEAD 0bde9c0

# 隔离环境（由 scripts/debug-d4/run-s3-phase-b.mjs 构造；token 不落盘）
$env:SKYLIGHT_HOME          = 'C:\Users\Administrator\AppData\Local\Temp\skylight-s3-phase-b-gC7oLV'
$env:SKYLIGHT_DEBUG_OPENOCD = '1'
$env:SKYLIGHT_OPENOCD_PATH  = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe'
$env:SKYLIGHT_OPENOCD_SCRIPTS = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\share\openocd\scripts'
# 不设 SKYLIGHT_OPENOCD_PREFIX_ARGS、SKYLIGHT_DEBUG_SIM
$env:HOME=$env:SKYLIGHT_HOME; $env:USERPROFILE=$env:SKYLIGHT_HOME
$env:APPDATA="$env:SKYLIGHT_HOME\appdata"; $env:LOCALAPPDATA="$env:SKYLIGHT_HOME\localappdata"
$env:TEMP="$env:SKYLIGHT_HOME\tmp"; $env:TMP=$env:TEMP
$env:IO_WORKBENCH_SHELL_SPAWN = 'never'

# 一条命令跑完整 Phase B（Host + dev MCP + 真实 OpenOCD + 窗口 + 串口 + 采样）
"C:\Program Files\nodejs\node.exe" scripts\debug-d4\run-s3-phase-b.mjs
```

- Host：`node app/main.mjs --shell=never`（真实子进程）；dev MCP：`node scripts/debug-d4/dev-mcp-openocd.mjs`（stdio，1 个 dev-only `debug` 工具）；窗口：仓库内 `electron` 的 `shell/main.mjs --user-data-dir=<隔离根>\ud --remote-debugging-port=<临时回环端口> --no-sandbox --disable-gpu`（本轮未走到窗口启动）。
- OpenOCD 参数（适配器固定构造，数组传参、不经 shell）：`-s <scripts> -c 'gdb_port disabled' -c 'telnet_port disabled' -c 'tcl_port 0' -c 'bindto 127.0.0.1' -f board/esp32s3-builtin.cfg`；因 open 失败，失败响应里没有 runtime.args，参数取自代码与 preflight（`SKYLIGHT_OPENOCD_PREFIX_ARGS=null`）。
- 真实工具只执行了 `--version`（preflight）与被 Host 以真实适配器启动后的 `init`/examination/Tcl `targets`；未执行 reset/flash/load/内存写/断点/eFuse。

---

## 3. E2E 步骤与结果

| 步骤 | operation id | 结果 |
|---|---|---|
| 1. `open`（dev MCP） | `op-d4-real-open` | ❌ 失败：`device/outcome-unknown{reason:'tcl-unexpected-response', response:'can't read "__skylight_ret": no such variable'}`；真实工具已启动并连接，但 `targets` 的 Tcl 封装求值失败 |
| 2. `state`（只读六轴） | — | 未执行（open 失败即停止） |
| 3. `run`（halt→pc/ps/a1→resume） | — | 未执行 |
| 4. `state`/`read`（同号/游标） | — | 未执行 |
| 5. `close` | — | 未执行（open 失败后由服务清理路径关闭适配器；Host 正常 shutdown） |
| 6. 窗口三面同号 | — | 未执行（窗口在 open 成功后才启动） |
| 7. 串口恢复 | — | ✅ COM19 重开，`RX ready` ×3，接收机在线 |

### 3.1 open 原始请求/响应（dev MCP → Host `/rpc`）

请求（stdio JSON-RPC，`mcp-exchange.json`）：

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"debug","arguments":{
  "command":"open","projectKey":"debug-s3-phase-b","operationId":"op-d4-real-open"}}}
```

响应（`result.structuredContent`，同号 `op-d4-real-open`）：

```json
{"operationId":"op-d4-real-open","tool":"debug","action":"debug.openocd","result":{
  "ok":false,
  "error":{"code":"device/outcome-unknown","message":"OpenOCD 响应无法识别","details":{
    "reason":"tcl-unexpected-response",
    "response":"can't read \"__skylight_ret\": no such variable",
    "operationId":"op-d4-real-open"}}}}
```

- 这是真实 OpenOCD Tcl server 对适配器 `targets` 封装脚本的**求值结果**：`targets` 本身被 `catch` 成功执行（没有进错误分支），随后 else 分支读取未定义变量而报错。错误文本不是假工具/串口输出。
- 时间线（`s3-e2e.json`/`runner-console.txt`）：preflight 完成 13:16:11Z；Host 启动；host-only 采样 13:16:13.8Z（service stats 全 0、无 OpenOCD）；open 在约 13:16:14–16Z 失败；Host exit 0；13:16:18.6Z 进程复核无 OpenOCD；13:16:19.1Z 重开 COM19。

---

## 4. 产品缺陷（阻塞 Phase B）

- **位置**：`host/debug-openocd-adapter.js:50-52`，`tclScriptFor(command)`。
- **实际发送的脚本**：

```tcl
if {[catch {targets} __skylight_err]} {
  set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"
} else {
  set __skylight_ret "##SKYLIGHT-OK:$__skylight_ret"
}
```

- **Tcl 语义**：`catch script resultVar` 在成功时把 `script` 的结果写入 `resultVar`（这里是 `__skylight_err`），不会创建 `__skylight_ret`。成功分支引用 `$__skylight_ret` 立即抛 `can't read "__skylight_ret": no such variable`。真实 OpenOCD 返回的文本与此完全一致。
- **最小修复（未应用，交评审/修复批次）**：成功分支改为

```tcl
set __skylight_ret "##SKYLIGHT-OK:$__skylight_err"
```

  错误分支保持 `$__skylight_err` 不变。修改后应补一条**真正执行 Tcl 封装**的用例/假工具路径（或最小 Tcl 求值断言），避免再次被“正则提取命令 + 回写前缀”的假工具掩盖。
- **影响范围**：所有真实 OpenOCD 的 Tcl 命令（open 的 `targets` 是第一条；后续 halt/reg/ps/a1/resume/status 同样会失败）。Phase A 的假工具 e2e、19 条变异、42 条负例都无法发现它，因为假工具不执行 Tcl。
- **未修改产品代码**：按任务要求停止并报告；本轮只新增测试运行器 `scripts/debug-d4/run-s3-phase-b.mjs` 与证据/报告。

### 4.1 为什么定向测试仍全绿

- `test/fixtures/debug-fake-openocd.mjs:145`：`const inner = /catch \{([\s\S]*?)\} __skylight_err/.exec(script)?.[1]?.trim() ?? '';` 只取命令文本，随后用 `socket.write('##SKYLIGHT-OK:...')` 回包；未执行 Tcl。
- `test/debug-openocd-adapter.test.mjs:429-435`：只断言脚本包含 `catch {reg pc} __skylight_err`、`##SKYLIGHT-OK:`、`##SKYLIGHT-ERR:`，没有断言变量定义。
- 本轮在未改产品代码的 HEAD 上复跑定向 7 文件：**58/58 通过**（`targeted-tests.txt`，12,264 ms）。这既说明回归未坏，也说明假工具路径无法覆盖真实 Tcl 语义。

---

## 5. 真实工具/连接证据分级（flags）

| 标记 | 值 | 依据 |
|---|---|---|
| `realOpenOcdExecuted` | **true** | 真实 `openocd.exe`（哈希/版本/脚本一致）由 Host 适配器启动；响应来自真实 Tcl server；`init`/examination 已发生。**未执行 halt/resume**（open 在 `targets` 处失败） |
| `boardConnected` | **true（推断）** | `host/debug-openocd-adapter.js:472-483` 只有在 `tclPort + toolVersion + serial(MAC) + [esp32s3.cpu0] Examination succeed` 四条都成立时才 `finishStartup`；`:846-851` 之后才 `connectTcl`/`sendCommand('targets')`。失败响应证明已走到该命令。**限制**：失败路径未暴露适配器 4 KiB 原始日志（service 只在成功路径组装 `runtime.logTail`），所以没有本次的 `Examination succeed` 原始行；不能把它写成“已看原始日志” |
| `realDeviceVerified` | **false** | 没有成功的 open/state/run/read/close，没有寄存器、resumed、窗口或 Tcl 端口关闭验证 |
| `fakeToolUsed` | **false** | 未设 `SKYLIGHT_OPENOCD_PREFIX_ARGS`；没有假工具进程/夹具 |

- **CPU1**：本轮未观测（open 失败，无原始日志）；S2 的 `Unexpected OCD_ID=00000000`/`Examination failed` 仍是**未定**；未 halt/读 CPU1、不声称双核。
- **连接期 reset/halt**：本轮未观测。按 runbook，串口在 OpenOCD 前关闭（13:16:10.6Z 结束，13:16:19.1Z 重开），连接窗口内没有串口捕获；失败路径也没有 OpenOCD 原始日志。只能写“未观测”，不能写“未发生”。S2 的 `Reset cause (21)` 仍未归因。
- **接收机**：重开后 `RX ready EWM22M 115200 frames=0 uart_errors=0` ×3（13:16:19.1/22.5/27.5Z），无 boot log、无断开；接收机在线。

---

## 6. 窗口

- 未启动。运行器在 open 成功后才启动 Electron；open 失败即停止，所以**没有窗口截图、没有 DOM 摘要、没有三面同号**。
- `s3-e2e.json.window=null`、`crossSurface=null`；`mcp-exchange.json` 只有 initialize/tools/list/open 与 1 条 Host RPC stats。

---

## 7. 串口前后

```text
# serial-pre.txt（OpenOCD 前，6 s）
# OPEN at=2026-12-18T13:16:04.5916779Z attempt=1
RX ready EWM22M 115200 frames=
RX ready EWM22M 115200 frames=0 uart_errors=0
# END at=2026-12-18T13:16:10.5618027Z totalChars=76 disconnects=0
```

```text
# serial-post.txt（close/清理后，12 s）
# OPEN at=2026-12-18T13:16:19.1280762Z attempt=1
RX ready EWM22M 115200 frames=
RX ready EWM22M 115200 frames=0 uart_errors=0      (×3，至 13:16:27.5Z)
# END at=2026-12-18T13:16:31.0591171Z totalChars=122 disconnects=0
```

- 未刷写、未 erase、未 reset（显式）；DTR/RTS 保持 false。
- 无 boot log 只能说明 12 秒窗口内没有新的 boot 输出，不能排除连接窗口（串口关闭期间）发生 reset/halt。

---

## 8. 资源、清理与残留

| 检查 | 结果 |
|---|---|
| open 前 service stats | `sessions/timers/listeners/processes/pending/stranded=0`，`enabled:true` |
| open 前 OS | 无 openocd/electron/skylight；3333/4444/6666 无监听 |
| open 失败后 OS | 无 OpenOCD 进程；无 Electron/Skylight |
| Host | `host.shutdown` 200 `accepted:true`，exit 0（pid 47656） |
| dev MCP | SIGTERM 退出，stderr 空 |
| 自回收 | `cleanup.ownOpenocdKilled=[]`（没有需要杀的 OpenOCD；只按记录 pid/父进程判定，未按映像名扫） |
| COM19 | 重开成功，`RX ready` ×3；PnP `Present=True/Status=OK/Problem=CM_PROB_NONE` |
| 临时隔离根 | `C:\Users\Administrator\AppData\Local\Temp\skylight-s3-phase-b-gC7oLV` 已删除（`removedAt` 记录） |
| 最终复核（13:18:21Z） | openocd/electron/skylight 0；COM19 OK；3333/4444/6666 无监听（`final-residue-check.txt`） |
| Tcl 端口 | **未记录**：open 失败，服务未返回 `tclPort`；进程已不存在，无法验证“原端口拒绝连接”。这是失败路径的证据缺口，不是通过项 |

- `s3-e2e.json.resources.summary` 中 `openSamplePresent/closedSamplePresent=false`、其余布尔值在“未进入 open/close”时为真空真；**不要**把它们读成资源闭环通过。`derived-assessment.json` 已标注。

---

## 9. 门禁与停止条件

| 门禁 | 结果 |
|---|---|
| PnP/驱动/COM19 | ✅ pass |
| 无其他 OpenOCD/Host/调试器 | ✅ pass（未杀任何进程） |
| 真工具版本/字节/SHA256/5 脚本 | ✅ pass |
| 三条隔离门 + 无假工具接缝 | ✅ pass（`gateProblem:null`） |
| 串口前置 | ✅ COM19 打开并关闭 |
| open（真实链路） | ❌ `tcl-unexpected-response`（产品缺陷） |
| 清理/回滚 | ✅ Host exit 0、OpenOCD 0、串口恢复 |
| 三面同号/窗口 | ⛔ 未执行 |
| 资源闭环 | ⛔ 未进入 close，不能判定 |

- **触发的停止条件**：发现产品缺陷（open 无法完成，真实 Tcl 封装错误）；按角色要求“发现产品缺陷时停止并报告”，未重试、未绕过。
- 未出现：工具版本/哈希不符、15 s 内无 CPU0 examination（无法观测，但启动门推断已过）、非 `127.0.0.1` 监听、CPU1 误报、多个 OpenOCD、稳定版 Host 被启动、`stranded>0` 证据（未采样 failure 后 stats；但无残留进程、Host exit 0）。

---

## 10. 未验 / 残余（本轮的，不改变缺陷结论）

1. **真实 Tcl 全链路**：除 `targets` 封装求值外的命令（halt/reg/ps/a1/resume/status/read/close）未执行；修复后需 Phase B 复跑。
2. **原始 OpenOCD 日志**：失败路径不暴露适配器日志；本次只有 Tcl 错误响应。CPU0 examination/boardConnected 是启动门代码路径推断。
3. **连接期 reset/halt**：未观测（串口关闭 + 无原始日志）；不承诺无扰。
4. **CPU1**：未观测；S2 的 `Unexpected OCD_ID=0` 仍未定；不声称双核。
5. **窗口/三面同号**：未执行；无截图。
6. **Tcl 端口关闭验证**：open 失败未暴露端口；进程已退出，无法做原端口拒绝连接验证。
7. **failure 后 service stats/stranded**：未采样；Host exit 0 且无 OpenOCD 进程，清理实际完成，但没有 `stranded:0` 的直接读数。
8. **Windows 树/孤儿**：仅确认本次 OpenOCD 进程 0；未验证父进程先退/Job Object（D4 既有残余）。
9. **D4 既有残余**：N1 隔离根只拒绝精确真实根（本次使用其子目录，属已知口径）；N4/N5/N6 不变。
10. **产品 MCP 第 13 工具**：仍未通过；dev MCP 不是产品面。

---

## 11. 是否完成 e2e

**否。** 失败点：`debug.openocd {command:'open'}` → 真实 OpenOCD Tcl `targets` 封装（`host/debug-openocd-adapter.js:51`）。`state`/`run`/`read`/`close`/窗口/三面同号均未进入。停止后清理完成、接收机在线；按要求未反复接板重试。

---

## 12. 证据索引（`deliverables/evidence/debug-s3-phase-b/`）

| 文件 | 内容 |
|---|---|
| `s3-e2e.json` / `s3-e2e.log` | 本次运行主证据：preflight、open 失败、串口、资源、清理、flags（raw） |
| `derived-assessment.json` | 派生评估：`realOpenOcdExecuted:true`、`boardConnected:true`、`realDeviceVerified:false` 的依据与限制；缺陷定位与最小修复 |
| `mcp-exchange.json` | dev MCP 原始 JSON-RPC（initialize/tools/list/open）与 Host RPC stats；同号 `op-d4-real-open`；无 token |
| `openocd-log-tail.txt` | 未生成（open 失败路径没有暴露日志）；文件不存在即表示此项未获得 |
| `serial-pre.txt` / `serial-post.txt` | COM19 前后原始捕获（`RX ready`） |
| `pnp-preflight.txt` / `pnp-post.txt` | PnP/驱动/固定端口原始快照 |
| `processes-preflight.txt` / `final-residue-check.txt` | 进程/监听前后复核 |
| `port-process-sampling.ndjson` / `resource-sampling.json` | 采样（open 前 host-only；failure 后无 open/close 样本） |
| `real-tool-check.json` / `real-tool-check-stdout.txt` | 真工具 `--version`、字节、SHA256、5 脚本 |
| `targeted-tests.txt` | 未改产品代码的定向 7 文件 **58/58 通过**（证明假工具掩盖缺陷） |
| `encoding-guard.txt` | 编码守卫 **6/6 通过**（新证据入库前按 index 检查） |
| `runner-console.txt` | 运行器控制台原始输出 |
| `host-stdout.txt` / `host-stderr.txt` / `dev-mcp-stderr.txt` | Host/dev MCP 输出（均空） |
| `sha256-manifest.json` | 证据逐文件 SHA256/字节数（提交后生成并随第二次提交更新） |
| `git-object-check.txt` | `git cat-file -e HEAD:<path>` 结果（提交后生成） |

- **token 未落盘**：discovery 文件里的 token 只在运行器内存中使用；证据只记录 Host url/pid/文件名。
- **假工具字段未混入**：`tool.kind='real-openocd'`，没有 `fakeOpenocd`/`prefixArgs` 证据；`fakeToolUsed:false`。
- 提交后 `sha256-manifest.json` 覆盖目录内文件（生成时不含 manifest 自身）；`git-object-check.txt` 在随后的小提交中加入并更新 manifest。

---

## 13. 隔离与边界自证

- 未进入/连接稳定版 Host；未读写 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`%LOCALAPPDATA%\Programs\Skylight`、真实 `~/.dsh`；未覆盖安装、未启动稳定版。
- 未动 G030、其他工作区、main；未 push/合并；未 `git worktree add/prune/remove`。
- 未改驱动/注册表/PATH；未刷写/擦除/写内存/断点/eFuse/安全配置；未 reset；未强制 CPU1；未 halt/读 CPU1。
- 只回收自己 spawn 的 Host/dev MCP/OpenOCD：Host 走 `host.shutdown`；OpenOCD 走适配器 close（本次由服务清理路径关闭），未按映像名扫、未杀未知进程。
- 只绑 `127.0.0.1`（参数 `bindto 127.0.0.1`、`tcl_port 0`；gdb/telnet disabled）；未观察到非回环监听（本轮未拿到 Tcl 端口，但无 OpenOCD 残留进程）。
- 隔离根为 `os.tmpdir()` 下的绝对路径，已删除；`HOME/APPDATA/LOCALAPPDATA/TEMP` 均重定向到该根；`IO_WORKBENCH_SHELL_SPAWN=never`。
- 公开面未改：未新增产品 MCP 工具/公开动作；本轮只新增测试运行器 `scripts/debug-d4/run-s3-phase-b.mjs` 与证据/报告。

---

## 14. 下一步建议

1. **修复**：`host/debug-openocd-adapter.js:51` 成功分支 `$__skylight_ret` → `$__skylight_err`；补真实 Tcl 封装求值用例（可用假工具执行 `catch`，或在测试里调用最小 Tcl/Jim 解释器），并把本报告作为 Phase B 首次失败的证据。
2. **复评**：修复后过独立评审，再派 Phase B 复跑；复跑仍按本 runbook 一次尝试、同样停止条件。
3. **复跑关注**：真实 `targets` 返回文本与 `esp32s3.cpu0/cpu1` 列表；启动门是否仍按 examination 等待；连接期 halt/Reset cause 是否被锁存；run 的 halt→pc/ps/a1→resume；close 后 Tcl 端口拒绝连接；窗口同号续用 `op-d4-real-run`。
4. **不建议**：在修复前再次接板、改用模拟/串口替代、手工执行 OpenOCD `halt/resume` 绕过适配器，或未评审直接改产品代码。

---

## 附：本轮新增/修改文件

- 新增：`scripts/debug-d4/run-s3-phase-b.mjs`（Phase B 运行器：preflight、隔离 Host、dev MCP、真实 OpenOCD、窗口、串口、采样、清理；本轮在 open 失败处停止）。
- 新增：`deliverables/U-调试专项-S3-真实端到端.md`（本报告）。
- 新增：`deliverables/evidence/debug-s3-phase-b/`（上述证据）。
- 未修改：`host/*`、`client-src/*`、`client.js`、`mcp/*`、`shell/*`、`package.json`、驱动/注册表/PATH、稳定版/安装线。
