# 调试专项 S3：ESP32-S3 真实端到端（Phase B，Tcl 包装修复后复跑）

- **日期**：2026-12-18。
- **分支/基线**：`yanen-bohoon/debug-d0`；Tcl 包装修复 `c535d3d`（代码 HEAD `775eb65`），定点复核 `01ac830` 🟢；本报告/证据/运行器提交后的 HEAD 由 worker_done 报回。
- **工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`。
- **性质**：真实 S3 端到端（真实 ESP-IDF OpenOCD + 真实 USB-JTAG 探针/板 + 隔离 dev Host + dev MCP + 真实 Electron 窗口）。**修复后共两次真实会话**：第一次（`after-fix-attempt1/`）所有 JTAG 步骤成功，但窗口在 run 前启动、产品不加轮询，快照停留在 `op-d4-real-open`，按窗口门判失败；修正运行器为 run 完成后启动窗口后重跑（`after-fix/`）通过。两次都保留证据。未改产品代码，未改驱动/注册表/PATH/稳定版/安装/G030，未 push/合并。
- **一句话结论**：**Phase B 真实 e2e 通过**。真实 OpenOCD 对 `targets` 的 Tcl 封装返回 `##SKYLIGHT-OK:` + 目标表（修复生效）；`open`/`state`/`run`/`read`/`close` 全链路成功，CPU0 halt 后读出 `pc=0x42015a15`、`ps=0x00060920`、`a1=0x3fcdb1a0` 并 `resume`；同一 `op-d4-real-run` 在 Host RPC、dev MCP 与真实 Electron 窗口三处可见；关闭后 `stats` 全 0、pid 不存在、Tcl 端口 `ECONNREFUSED`；COM19 重开捕获 `RX ready` ×3。CPU1 仍 `Unexpected OCD_ID=0`/`Examination failed`，**未定**，不声称双核；连接期 `halt/Reset cause 21` 已锁存并记录，不承诺无扰；原始日志只得到产品暴露的 4 KiB open 尾巴（限制见 §5）。

---

## 0. 结论摘要

1. **e2e 通过（`after-fix/s3-e2e.json.e2ePass:true`）**：`realOpenOcdExecuted:true`、`boardConnected:true`、`realDeviceVerified:true`、`fakeToolUsed:false`；无 `stopReason`。前置、open、state、run、state/read、窗口、close、串口、资源全部满足本轮 runbook。
2. **前置全过**：COM19/MI_00 `usbser`、MI_02 `WINUSB`/`oem37.inf`/libwdi、composite `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C` 唯一且 OK；无 openocd/electron/skylight；真工具 4,131,328 B、SHA256 `46ffe44c…d14d878`、版本 `v0.12.0-esp32-20240318`、5 脚本哈希一致；三条隔离门成立；未设 `SKYLIGHT_OPENOCD_PREFIX_ARGS`；COM19 在 OpenOCD 前打开成功并关闭。
3. **open**：`esp_usb_jtag: serial (CC:68:C7:8D:B4:0C)`、`[esp32s3.cpu0] Examination succeed`、Tcl 端口 51373、OpenOCD pid 6976；等待 examination 114 ms、连接日志 settle 134 ms；连接期 `Target halted, PC=0x42015A1A`、`Reset cause (21) - (USB UART reset)` 已锁存；CPU1 `Unexpected OCD_ID=00000000`/`Examination failed` → 未定；六轴全 `source=openocd`、`occupancy=busy`；`deviceId=esp32s3:CC:68:C7:8D:B4:0C`、端点 `usb-jtag://303A:1001/<MAC>`、binding confirmed。
4. **run**：`op-d4-real-run` → `targets esp32s3.cpu0` → `halt` → `reg pc/ps/a1` → `resume`；`halting=true`、`resumed:true`、`targetStateUnknown:false`，寄存器如上；Host RPC 在 run 发起后 66 ms 观测到同一 operation id 的 `succeeded`；run 期间采样到 `pending=1`、`processes=1`、仅回环 Tcl 监听。
5. **三面同号**：`op-d4-real-run` 在 Host `/rpc`（state 摘要）、dev MCP（run/state/read 响应与游标）与真实 Electron 窗口（`[ocd] debug op=op-d4-real-run · action=debug.run · phase=succeeded · progress=1/1 · session=openocd-debug-1 · source=openocd`）三处可见；截图 `window-s3-device-summary.png`。
6. **close**：`op-d4-real-close`、`closed:true`、`occupancy:idle`、`cpu:unknown(debug-closed)`；`stats.sessions/timers/listeners/processes/pending/stranded` 全 0；pid 6976 不存在；原 Tcl 端口 51373 `ECONNREFUSED`；Host `host.shutdown` 200、exit 0；dev MCP 退出；窗口进程 0；临时隔离根删除。
7. **串口**：OpenOCD 前 `serial-pre.txt` 捕获 `RX ready` ×2；关闭后重开 COM19，`serial-post.txt` 捕获 `RX ready` ×3（至 14:06:32.79Z），无 boot log、无断开；PnP 复核 COM19/composite/MI_02 全 OK。接收机在线。
8. **CPU1/连接副作用**：CPU1 仍是 S2 的 `Unexpected OCD_ID=0`/examination failed，**未定**；未 halt/读 CPU1、未 reset CPU1、`dualCoreClaim:false`；连接期发生一次 halt 与 `Reset cause 21 (USB UART reset)`，归因未证明，不承诺无扰。
9. **历史**：首次 Phase B（HEAD `0bde9c0`）在真实 Tcl 封装的 `targets` 处失败（`can't read "__skylight_ret": no such variable`）；修复 `c535d3d`（成功分支读 `$__skylight_err`）经 `01ac830` 定点复核 🟢。首次失败证据仍在证据目录顶层，见 §1。

---

## 1. 历史：首次 Phase B 失败与修复

| 项 | 内容 |
|---|---|
| 首次尝试（本目录顶层 `s3-e2e.json` 等） | 产品 HEAD `0bde9c0`；真实 OpenOCD 启动并连接后，`debug.openocd open` 在第一条 Tcl 命令 `targets` 上失败：`device/outcome-unknown{reason:'tcl-unexpected-response', response:'can't read "__skylight_ret": no such variable'}` |
| 根因 | `host/debug-openocd-adapter.js:51` 的 `tclScriptFor()` 成功分支读未定义变量 `__skylight_ret`；Tcl `catch script resultVar` 把结果写入 `__skylight_err`，从不创建 `__skylight_ret` |
| 假工具为何没发现 | 旧夹具正则提取 `catch {…}` 内命令并回写预设前缀，不执行 Tcl；定向测试只断言脚本文本含前缀 |
| 修复 | `c535d3d`：成功分支改读 `$__skylight_err`；假工具改为执行 catch/set 变量语义；新增真 `tclsh.exe` 执行用例与 M27 生产变异；`775eb65` 刷新证据/manifest |
| 定点复核 | `01ac830` 🟢：代码形状、真 tclsh、假工具语义、M27、59/59 定向、全量 1931/1914/7/10（7 红为基线同名）、变异 20/20、负例 42/42、编码 6/6 |
| 本轮关系 | 本轮只重跑实机；未改产品代码。首次失败证据保留在证据目录顶层（含 `derived-assessment.json`） |

---

## 2. 前置检查（复跑，全部通过）

| 项 | 实测 | 结果 |
|---|---|---|
| COM19 | `USB\VID_303A&PID_1001&MI_00\7&2A87C208&0&0000`，`Status=OK`、`Present=True`、`Problem=CM_PROB_NONE`、`Service=usbser` | ✅ |
| composite | `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C`，`Status=OK`；仅 1 个 303A:1001 composite | ✅ |
| MI_02 | `Status=OK`、`Service=WinUSB`、`InfPath=oem37.inf`、`Provider=libwdi`、`Problem=CM_PROB_NONE` | ✅ 未改驱动 |
| 进程 | openocd/electron/skylight 0；3333/4444/6666 无监听 | ✅ 未杀进程 |
| 真工具 | 字节 4,131,328；SHA256 `46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878`；`--version` 匹配；5 脚本 SHA256 一致 | ✅ |
| 隔离门 | `SKYLIGHT_DEBUG_OPENOCD=1`、绝对隔离 `SKYLIGHT_HOME`、绝对 `SKYLIGHT_OPENOCD_PATH`/+`SCRIPTS`；`debugOpenOcdGateProblem()===null`；`PREFIX_ARGS`/`DEBUG_SIM` 未设 | ✅ |
| 串口前置 | COM19 `# OPEN` attempt=1，`RX ready` ×2，`# END`，随后关闭；OpenOCD 期间不持有 | ✅ |
| 稳定版/其他 | 无稳定版 Host；未进入安装/真实用户数据/G030/其他工作区 | ✅ |

原始：`after-fix/pnp-preflight.txt`、`after-fix/processes-preflight.txt`、`after-fix/real-tool-check.json`、`after-fix/s3-e2e.json.preflight`。

---

## 3. 环境与命令

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\debug-d0   # code HEAD 775eb65（review 01ac830）

$env:SKYLIGHT_HOME          = 'C:\Users\Administrator\AppData\Local\Temp\skylight-s3-phase-b-bs8sfK'
$env:SKYLIGHT_DEBUG_OPENOCD = '1'
$env:SKYLIGHT_OPENOCD_PATH  = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe'
$env:SKYLIGHT_OPENOCD_SCRIPTS = 'C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\share\openocd\scripts'
# 不设 SKYLIGHT_OPENOCD_PREFIX_ARGS / SKYLIGHT_DEBUG_SIM
$env:HOME=$env:SKYLIGHT_HOME; $env:USERPROFILE=$env:SKYLIGHT_HOME
$env:APPDATA="$env:SKYLIGHT_HOME\appdata"; $env:LOCALAPPDATA="$env:SKYLIGHT_HOME\localappdata"
$env:TEMP="$env:SKYLIGHT_HOME\tmp"; $env:TMP=$env:TEMP
$env:IO_WORKBENCH_SHELL_SPAWN = 'never'

"C:\Program Files\nodejs\node.exe" scripts\debug-d4\run-s3-phase-b.mjs `
  --out deliverables\evidence\debug-s3-phase-b\after-fix
```

- Host：`node app/main.mjs --shell=never`（pid 69664，discovery `host-69664-qmhayo6b.json`，`http://127.0.0.1:51367`）。
- dev MCP：`node scripts/debug-d4/dev-mcp-openocd.mjs`（stdio；server `skylight-debug-openocd-dev-mcp` 0.0.0-dev；1 个 dev-only `debug` 工具）。
- 窗口：仓库内 Electron（pid 55048，CDP 回环 51389），`shell/main.mjs --user-data-dir=<隔离根>\ud --remote-debugging-port=51389 --no-sandbox --disable-gpu`；只读既有 `[data-sh-device-summary]`，不改 UI。
- OpenOCD 实际参数（`after-fix/s3-e2e.json.open.runtime.args`）：`-s <scripts> -c 'gdb_port disabled' -c 'telnet_port disabled' -c 'tcl_port 0' -c 'bindto 127.0.0.1' -f board/esp32s3-builtin.cfg`；未使用假工具接缝。
- 允许的操作：`init`/`targets`/短暂 `halt`/读 `pc/ps/a1`/`resume`/`shutdown`；未 reset/flash/load/内存写/断点/eFuse/安全配置。

---

## 4. E2E 步骤与结果（`after-fix/`，最终通过）

| 步骤 | 请求 operation id | 结果 |
|---|---|---|
| 1 `open`（dev MCP） | `op-d4-real-open` | ✅ `ok:true`；MAC/Tcl 端口/CPU0/CPU1/reset cause 见 §4.1 |
| 2 `state`（dev MCP） | MCP 自动 id `dev-mcp-openocd-24316-1` | ✅ 只读摘要：session open、六轴全 `source=openocd`、`occupancy=busy`；未刷新六轴 |
| 3 `run`（dev MCP） | `op-d4-real-run` | ✅ halt→pc/ps/a1→resume；`resumed:true`；寄存器见 §4.3 |
| 4 `state`/`read`（dev MCP） | `dev-mcp-openocd-24316-2` / `-3` | ✅ 摘要 `command.operationId=op-d4-real-run`、`succeeded`、`progress=1/1`；游标 1→4，phases `started/progress/succeeded`，operationIds `[op-d4-real-run]`，`dropped:0` |
| 5 窗口（真实 Electron） | — | ✅ 既有 `recent.feedback` 显示 `op-d4-real-run`；截图见 §4.5 |
| 6 `close`（dev MCP） | `op-d4-real-close` | ✅ `closed:true`；stats 全 0、pid 不存在、Tcl 端口拒绝连接 |
| 7 串口恢复 | — | ✅ COM19 重开，`RX ready` ×3 |
| 8 资源采样 | — | ✅ 1 进程/1 回环监听；关闭后 0 残留（§6） |

### 4.1 open

```text
deviceId        esp32s3:CC:68:C7:8D:B4:0C
endpoint        usb-jtag:CC:68:C7:8D:B4:0C · usb-jtag://303A:1001/CC:68:C7:8D:B4:0C · binding=confirmed
toolVersion     v0.12.0-esp32-20240318
pid / tclPort   6976 / 51373（bind 127.0.0.1）
CPU0            Examination succeed（waitedForExam=true，waitMs=114，settle=134ms，connectionLogsObserved=true）
CPU1            Unexpected OCD_ID = 00000000 → Examination failed（未定；未 halt/读 CPU1）
连接期          Target halted, PC=0x42015A1A；Reset cause (21) - (USB UART reset)（已锁存）
六轴            interface=online / probe=available / target=reachable / cpu=halted / firmware=unknown(image-unverified) / occupancy=busy
轴来源          interface/probe/target/cpu/firmware/occupancy 全部 source=openocd
串口关系        serialRelation.unified=false（调试端点与 COM19 分开登记）
Run             runId=run-1
```

- `open.target.targets` 是真实 `targets` 输出的按空白切分（含表头与 CPU0/CPU1 行），不是干净的 target 名数组；`esp32s3.cpu0` 在其中，检查通过。这是 Phase B 观察到的**非阻塞**数据形状问题（见 §9）。
- 连接期 halt/reset 与 S2 一致；归因（OpenOCD 还是前序 USB reset）未证明。

### 4.2 state（open 后）

- `summary.state='open'`、`generation=1`、`runId=run-1`、`command=null`、`isolated=false`、`restartRequired=false`。
- 六轴与 §4.1 相同且全部 `source=openocd`；只读，不刷新六轴。

### 4.3 run（probe）

```text
operationId     op-d4-real-run（dev MCP 头 + 服务会话摘要同号）
halted          true
registers       pc=0x42015a15 · ps=0x00060920 · a1=0x3fcdb1a0
resumed         true
targetStateUnknown false
cpu1Examination failed（dualCoreClaim=false）
resetCause      {code:21, text:'USB UART reset'}（连接期锁存）
timeline        Host RPC 在 run 发起后 66 ms 观测到同一 op 的 succeeded；之后 post-run Host RPC 再次确认
采样            run 期间 service pending=1、processes=1、listeners=2（Tcl socket + signal）、TCP 51373 可连
```

- 寄存器值来自真实 CPU0；`pc` 与 S2 的 halt PC 同一区域（`0x42015axx`），未做 ELF 行号断言。
- 只读 CPU0 三个寄存器；未读 CPU1、未写内存、未设断点、未 reset。

### 4.4 state / read（run 后）

- dev MCP `state`：`summary.command.operationId='op-d4-real-run'`、`state='succeeded'`、`progress={step:1,steps:1,percent:100}`；六轴 `cpu=running`、`occupancy=busy`、全部 source=openocd。
- dev MCP `read(cursor:0)`：entries 3 条（started/progress/succeeded），`nextCursor=4`、`earliestCursor=1`、`dropped=0`，operationIds 只有 `op-d4-real-run`。
- Host `/rpc` `debug.openocd state`：同一 `op-d4-real-run`（`rpcExchanges` 记录）。

### 4.5 窗口（真实 Electron，既有设备摘要）

窗口文本（`after-fix/s3-e2e.json.window.afterRun.text`，完整）：

```text
设备状态 · ESP32-S3 CC:68:C7:8D:B4:0C
已确认
仅探针
（已失效） · 最后观测 2026-12-18 22:06:06
Host 设备投影 2026-12-18 22:06:13
刷新设备投影
在线证据：interface=online · source=openocd · observedAt=2026-12-18 22:06:06 · validUntil=2026-12-18 22:06:36
interface=online · probe=available · target=unknown(stale) · cpu=unknown(stale) · firmware=unknown(image-unverified) · occupancy=unknown(stale)
操作者 / 当前动作 / 阶段 / 进度 / 等待原因：未提供（批次 2）
最近设备反馈
[来源未验证] 22:06:14.065 （已失效）
[ocd] debug op=op-d4-real-run · action=debug.run · phase=succeeded · progress=1/1 · session=openocd-debug-1 · source=openocd
无法定位到原始片段（证据引用未提供）
最近验证：未验证（Host 无验证记录）
· 最近异常：（已失效） · stale
外部编译 / IDE / 仪器：未接入
展开六轴原值与证据
```

- `window.status='ready'`、`hasDeviceSummary=true`、`showsDevice=true`、`operationIdVisible=true`、`showsOpenOcdFeedback=true`；`crossSurface.windowVisible=true`。
- 截图：`after-fix/window-s3-device-summary.png`（run 后）、`after-fix/window-s3-after-close.png`（close 后）。截图里 `op-d4-real-run` 可见；既有 `maxWidth:52ch` 把行尾截到 `phase=s…`，完整文本以 JSON 为准（D4 §6.2 同款限制）。
- **显示 TTL**：窗口在 run 完成后才启动（Electron 启动约 6–7 s），设备投影的 target/cpu/occupancy 观测已超过客户端显示 TTL，因此显示 `unknown(stale)`/`（已失效）`；这是既有“快照 + 不轮询”的显示行为，不是 e2e 失败。Host RPC / dev MCP 的同一 run 摘要显示 `cpu=running`、`occupancy=busy`；`after-fix-attempt1/window-s3-open.png` 是在 run 前打开的窗口快照，显示 `cpu=halted`、`occupancy=busy`（`source=openocd`），可对照。
- 窗口 stderr 仍有隔离 profile 的 `[shell] userData 迁移失败（Failed to get 'appData' path）` 噪声（D1/D4 既有残余），不影响摘要读取。

### 4.6 close

```text
operationId   op-d4-real-close
closed        true
summary.state closed
targetState   unverified（目标最终状态未直接核验；本次 run 已 resume）
occupancy     idle
cpu           unknown(debug-closed)
stats         sessions=0 · timers=0 · listeners=0 · processes=0 · pending=0 · stranded=0 · isolated=0
pid           6976 → 不存在（pidAlive=false）
Tcl 端口      51373 → ECONNREFUSED（关闭后 tcpProbe）
Host          host.shutdown 200 accepted=true，exit 0；dev MCP SIGTERM 退出；窗口进程 0
```

- `interface/probe/target` 在 close 后因既有 TTL 显示 `unknown(stale)`/`host:ttl`；`cpu=unknown(debug-closed)`、`occupancy=idle` 由调试服务写入。
- 关闭后原端口 51373 由最终复核再测一次仍拒绝连接（`after-fix/final-residue-check.txt`）。

### 4.7 三面同号

```text
operationId       op-d4-real-run
hostRpcVisible    true（Host /rpc state 摘要，run 中/run 后两次）
mcpVisible        true（dev MCP run 响应 + state 摘要 + read 游标）
windowVisible     true（既有 [data-sh-device-summary] 的 recent.feedback）
windowRequested   true · windowStatus=ready
```

### 4.8 串口

```text
# serial-pre.txt（OpenOCD 前，6 s）
# OPEN at=2026-12-18T14:05:53.2578710Z attempt=1
RX ready EWM22M 115200 frames=
RX ready EWM22M 115200 frames=0 uart_errors=0
# END at=2026-12-18T14:05:59.2080236Z totalChars=76 disconnects=0

# serial-post.txt（close/清理后，12 s）
# OPEN at=2026-12-18T14:06:25.8516641Z attempt=1
RX ready EWM22M 115200 frames=
RX ready EWM22M 115200 frames=0 uart_errors=0      （×3，至 14:06:32.7900034Z）
# END at=2026-12-18T14:06:37.7940965Z totalChars=122 disconnects=0
```

- 未刷写/erase/显式 reset；DTR/RTS=false。接收机在线。
- 连接窗口内串口关闭，无法从串口判断连接期 reset/halt；OpenOCD 日志给出 `Reset cause 21`，不承诺无扰。

---

## 5. 原始 OpenOCD 日志 / 诊断

产品只暴露 `open.runtime.logTail`（服务把适配器 256 KiB 有界尾巴截到最后 **4096 字符**）。本次 tail 1,597 B，覆盖完整启动 + 连接，已保存 `after-fix/openocd-log-tail.txt`（按仓库 `.gitattributes` 将原始 CRLF 归一为 LF）；关键行：

```text
Open On-Chip Debugger v0.12.0-esp32-20240318 (2024-03-18-18:26)
Info : esp_usb_jtag: VID set to 0x303a and PID to 0x1001
Info : Listening on port 51373 for tcl connections
Info : telnet server disabled
Info : esp_usb_jtag: serial (CC:68:C7:8D:B4:0C)
Info : esp_usb_jtag: Device found. Base speed 40000KHz, div range 1 to 255
Info : JTAG tap: esp32s3.cpu0 tap/device found: 0x120034e5 (mfg: 0x272 (Tensilica), part: 0x2003, ver: 0x1)
Info : JTAG tap: esp32s3.cpu1 tap/device found: 0x120034e5 (mfg: 0x272 (Tensilica), part: 0x2003, ver: 0x1)
Info : [esp32s3.cpu0] Examination succeed
Warn : [esp32s3.cpu1] Unexpected OCD_ID = 00000000
Error: [esp32s3.cpu1] Examination failed
Warn : target esp32s3.cpu1 examination failed
Info : gdb port disabled
Info : gdb port disabled
Info : accepting 'tcl' connection on tcp/0
##SKYLIGHT-OK:    TargetName         Type       Endian TapName            State
--  ------------------ ---------- ------ ------------------ ------------
 0  esp32s3.cpu0       esp32s3    little esp32s3.cpu0       running
 1* esp32s3.cpu1       esp32s3    little esp32s3.cpu1       running
Info : [esp32s3.cpu0] Target halted, PC=0x42015A1A, debug_reason=00000000
Info : [esp32s3.cpu0] Reset cause (21) - (USB UART reset)
Warn : [esp32s3.cpu1] Unexpected OCD_ID = 00000000
Error: [esp32s3.cpu1] Examination failed
```

- `##SKYLIGHT-OK:` + targets 表是**真实 OpenOCD Tcl server 执行修复后封装**的直接证据（首次失败的 `can't read "__skylight_ret"` 不再出现）。
- **限制**：完整 stderr（256 KiB 适配器内部尾巴）未通过 Host/MCP 暴露；run 的 halt/resume 日志在 open 之后，不在该 4 KiB 快照里；关闭期日志也未暴露。本轮不伪造、不用假工具替代，只保留产品实际暴露的 tail + run/close 结果信封。若后续要完整日志，需要产品增加只读诊断出口（评审后）。
- CPU1 未定；未强制 examine、未 halt/读 CPU1、未声称双核。

---

## 6. 资源、进程与清理

| 阶段 | service stats | OS 采样 |
|---|---|---|
| host-only（open 前） | 全 0 | 无 openocd/electron/skylight；无固定端口监听 |
| open-idle | sessions=1、processes=1、listeners=1、pending=0 | OpenOCD pid 6976；唯一监听 `127.0.0.1:51373`；pidAlive=true；Tcl 可连 |
| run-issued（在途） | sessions=1、processes=1、listeners=2、pending=1、timers=1 | 仍仅 pid 6976 + `127.0.0.1:51373`；无 gdb/telnet/非回环 |
| run-done | sessions=1、processes=1、listeners=1、pending=0 | 同上 |
| closed | sessions/timers/listeners/processes/pending/stranded 全 0 | pid 6976 不存在；Tcl 51373 `ECONNREFUSED`；窗口的 4 个 Electron 子进程在采样时仍活（随后由运行器关闭） |
| 最终复核（14:07:49Z） | — | openocd/electron/skylight 0；COM19 OK；3333/4444/6666 无监听；51373 拒绝连接 |

- Host exit 0；dev MCP SIGTERM；窗口进程 0（`processesPost.electron=[]`）；`cleanup.ownOpenocdKilled=[]`（无需按树回收；OpenOCD 由适配器 `shutdown` 正常退出）。
- 临时隔离根 `C:\Users\Administrator\AppData\Local\Temp\skylight-s3-phase-b-bs8sfK` 已删除（`removedAt`）。未按映像名扫、未杀未知进程。

---

## 7. 门禁与停止条件

| 门禁 | 结果 |
|---|---|
| PnP/驱动/COM19 | ✅ |
| 无其他 OpenOCD/Host/调试器 | ✅ |
| 真工具版本/字节/SHA256/5 脚本 | ✅ |
| 三条隔离门 + 无假工具接缝 | ✅ |
| 串口前置 | ✅ |
| open/state/run/read/close | ✅ |
| 窗口同号/三面 | ✅（窗口为 run 后快照；TTL 显示 stale，见 §4.5） |
| stats 全 0 / pid 不存在 / 端口拒绝 | ✅ |
| 串口恢复 | ✅ RX ready ×3 |
| 资源零残留 | ✅ |
| 定向回归（8 文件） | ✅ **59/59**（`after-fix/targeted-tests.txt`，含真 tclsh wrapper 用例） |

- 未触发任何停止条件；未重试失败步骤、未绕过。两次真实会话的记录见 §8。

---

## 8. 两次真实会话记录（修复后）

| | attempt 1（`after-fix-attempt1/`） | attempt 2（`after-fix/`，最终） |
|---|---|---|
| 时间 | 14:01–14:03Z | 14:05–14:06Z |
| open | ✅ pid 11224、tclPort 50964、CPU0 succeed、CPU1 failed、halt PC 0x42015A15、Reset cause 21 | ✅ pid 6976、tclPort 51373、CPU0 succeed、CPU1 failed、halt PC 0x42015A1A、Reset cause 21 |
| state/run/read/close | ✅ run pc=0x42015a3d、ps=0x00060920、a1=0x3fcdb1a0、resumed=true；close stats 全 0、端口拒绝 | ✅ run pc=0x42015a15、ps=0x00060920、a1=0x3fcdb1a0、resumed=true；close 同 |
| 窗口 | 运行器在 run 前启动窗口，产品不轮询，快照停留 `op-d4-real-open`；按窗口门判失败（`e2ePass:false`） | run 完成后启动窗口，快照显示 `op-d4-real-run`；`e2ePass:true` |
| 判定 | 失败仅因测试工具开窗时机（非产品缺陷）；JTAG/串口/资源均通过；证据保留 | 通过 |
| 修复动作 | 运行器把窗口启动移到 run 之后（并保留“刷新设备投影”按钮兜底）；未改产品代码 | — |

- attempt 1 的窗口 `window-s3-open.png` 显示 `cpu=halted · occupancy=busy` 与 `op-d4-real-open`，可作为“窗口能读既有六轴”的对照；attempt 2 的窗口显示 run op（TTL 后 axes 为 stale）。两次合起来覆盖“open 快照”和“run 同号”。

---

## 9. 未验 / 残余

1. **CPU1**：仍 `Unexpected OCD_ID=0`/examination failed；未 halt/读 CPU1、未 reset CPU1；S2 候选解释（应用未启动 CPU1）仍**未定**；不声称双核。
2. **连接 reset/halt 归因**：`Target halted, PC=0x42015A1A` 与 `Reset cause 21 (USB UART reset)` 已记录，但归因于 OpenOCD 还是前序 USB reset 未证明；不承诺无扰。
3. **原始日志**：只得到 4 KiB open tail；完整 stderr、run/close 期日志未暴露（产品无诊断出口）。本轮未用假工具或串口替代。
4. **窗口显示 TTL/截断**：run 后启动窗口时 target/cpu/occupancy 已超显示 TTL，显示 `unknown(stale)`/`（已失效）`；52ch 截断行尾；完整文本在 JSON。均为既有显示行为，不是调试链路失败。
5. **`open.target.targets` 形状**：真实 `targets` 返回表格式文本，适配器按空白切分后得到含表头/行号的 token 数组；`esp32s3.cpu0` 检查通过，但不是干净 target 名数组（非阻塞数据形状问题，建议后续规范化或记录）。
6. **D4 既有残余**：R1（settle 窗口内工具死亡仍可能 open 成功）、R2（连接日志晚于 500ms settle 的快照）、R3（probe halt 被锁存为 connection halt）、N1（隔离根只拒绝精确真实根，本次用其子目录）、N4/N5/N6 未变。
7. **冒烟范围**：一次 open/run/close；未做长时 soak、反复 open/close、并发 state/cancel、跨 Host 探针仲裁。
8. **调试端点 vs 串口**：`serialRelation.unified=false`，未合并 COM19；两者分开登记。
9. **产品 MCP 第 13 工具**：仍未通过；dev MCP 不是产品面。
10. **窗口 profile**：隔离临时 profile 的 `userData 迁移失败` 噪声仍在。

---

## 10. 是否完成 e2e

**是（attempt 2）。** `after-fix/s3-e2e.json`：

```json
{
  "e2ePass": true,
  "stopReason": null,
  "flags": {
    "realOpenOcdExecuted": true,
    "boardConnected": true,
    "realDeviceVerified": true,
    "fakeToolUsed": false
  }
}
```

- `realOpenOcdExecuted:true`：真实工具启动、init/examination、Tcl `targets`/halt/reg/resume/shutdown 均实际执行。
- `boardConnected:true`：真实 MAC/端点/CPU0 examination、halt PC 与 Reset cause 有原始日志行（`openocd-log-tail.txt`）。
- `realDeviceVerified:true`：CPU0 寄存器读出 + resume + close 资源回收 + 串口恢复同一会话内完成。
- `fakeToolUsed:false`：未设前缀接缝，无假工具进程。

---

## 11. 证据索引

### 11.1 本次通过（`deliverables/evidence/debug-s3-phase-b/after-fix/`）

| 文件 | 内容 |
|---|---|
| `s3-e2e.json` / `s3-e2e.log` | 最终通过证据：preflight、open/state/run/read/close、窗口、串口、资源、flags |
| `openocd-log-tail.txt` | 产品暴露的 4 KiB OpenOCD 原始日志（含 `##SKYLIGHT-OK:` + targets 表） |
| `mcp-exchange.json` | dev MCP 原始交换（initialize/tools·list/open/state/run/state/read/close）与 Host RPC；无 token |
| `window-s3-device-summary.png` / `window-s3-after-close.png` | 真实 Electron 窗口截图（run op / close 后） |
| `port-process-sampling.ndjson` / `resource-sampling.json` | open-idle / run-issued / run-done / closed 逐样本 |
| `serial-pre.txt` / `serial-post.txt` | COM19 前后 `RX ready` |
| `pnp-preflight.txt` / `pnp-post.txt` | PnP/驱动/固定端口 |
| `processes-preflight.txt` / `final-residue-check.txt` | 进程/监听/端口前后复核 |
| `real-tool-check.json` / `real-tool-check-stdout.txt` | 真工具版本/字节/SHA256/5 脚本 |
| `targeted-tests.txt` | 8 文件 **59/59** |
| `runner-console.txt` | 运行器控制台 |
| `host-stdout.txt` / `host-stderr.txt` / `dev-mcp-stderr.txt` / `window-stdout.txt` / `window-stderr.txt` | 进程输出（窗口 stderr 有既有 migration 噪声） |

### 11.2 修复后第一次会话（`after-fix-attempt1/`）

同结构；JTAG/串口/资源通过，窗口停留 open op，`e2ePass:false`。用于说明窗口不轮询与运行器开窗时机的取舍。

### 11.3 首次失败（证据目录顶层，HEAD `0bde9c0`）

`s3-e2e.json`、`derived-assessment.json`、`mcp-exchange.json`、`serial-*.txt`、`pnp-*.txt`、`processes-*.txt`、`real-tool-check.json`、`targeted-tests.txt`、`encoding-guard.txt`、`git-object-check.txt` 等；记录 `can't read "__skylight_ret"` 与清理。

### 11.4 清单与入库证明

- `sha256-manifest.json`：证据目录逐文件 SHA256/字节数（递归包含三个运行；生成时排除 manifest 自身）。
- `git-object-check-after-fix.txt`：提交后用 `git cat-file -e HEAD:<path>` 对 manifest 全量逐文件核对（另含报告与运行器）；首次失败批次的 `git-object-check.txt` 保留。
- 提交后 `git status` 干净；manifest 哈希与工作区逐文件重算一致。

---

## 12. 隔离与边界自证

- 未进入/连接稳定版 Host；未读写 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`%LOCALAPPDATA%\Programs\Skylight`、真实 `~/.dsh`；未覆盖安装、未启动稳定版。
- 未动 G030、其他工作区、main；未 push/合并；未 `git worktree add/prune/remove`。
- 未改驱动/注册表/PATH；未刷写/擦除/写内存/断点/eFuse/安全配置；未 reset；未强制 CPU1；未 halt/读 CPU1。
- 只绑 `127.0.0.1`（参数 `bindto 127.0.0.1`、`tcl_port 0`；gdb/telnet disabled）；运行中唯一监听 `127.0.0.1:51373`，无 3333/4444/6666，无非回环；关闭后拒绝连接。
- 只回收自己 spawn 的进程：Host `host.shutdown` exit 0；OpenOCD 由适配器 `shutdown` 正常退出；窗口 SIGTERM/树回收；未按映像名扫、未杀未知进程。
- 隔离根为 `os.tmpdir()` 下绝对路径，已删除；`HOME/APPDATA/LOCALAPPDATA/TEMP` 重定向；`IO_WORKBENCH_SHELL_SPAWN=never`。
- 本轮只改测试运行器 `scripts/debug-d4/run-s3-phase-b.mjs`（新增 `--out`、窗口启动时机与刷新兜底）与证据/报告；产品代码零 diff。

---

## 13. 下一步建议

1. **Phase B 已完成**；可进入后续批次（如 CPU1 双核判定、探针租约、完整日志诊断出口）。
2. 若后续仍要真实 e2e：沿用本 runbook；窗口证据建议在 run 后立即读取或用既有“刷新设备投影”按钮；接受显示 TTL 会把 axes 标为 stale。
3. `open.target.targets` 的真实表格式响应可规范化（非阻塞）。
4. 产品 MCP 第 13 工具、完整原始日志出口、R1/R2/R3 等 D4 残余仍需独立评审与批次。

---

## 附：本轮新增/修改文件

- 修改：`scripts/debug-d4/run-s3-phase-b.mjs`（`--out`；窗口在 run 后启动/刷新兜底；记录截图列表）。
- 新增：`deliverables/evidence/debug-s3-phase-b/after-fix/`、`deliverables/evidence/debug-s3-phase-b/after-fix-attempt1/`。
- 更新：`deliverables/U-调试专项-S3-真实端到端.md`、证据 `sha256-manifest.json`、`git-object-check-after-fix.txt`。
- 未修改：`host/*`、`client-src/*`、`client.js`、`mcp/*`、`shell/*`、`package.json`、驱动/注册表/PATH、稳定版/安装线。
