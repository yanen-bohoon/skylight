# 调试专项 S3：ESP32-S3 真机现场演示（可见窗口 + 10 分钟会话）

- **日期**：2026-12-18。
- **分支/基线**：`yanen-bohoon/debug-d0`；Tcl 包装修复 `c535d3d`（代码 HEAD `775eb65`），定点复核 `01ac830` 🟢；本报告/证据/演示运行器提交后的 HEAD 由 worker_done 报回。
- **工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`。
- **性质**：现场演示运行，不新增产品功能；只改 test-only 运行器 `scripts/debug-d4/run-s3-phase-b.mjs`（新增 `--demo`/`--hold-ms`/`--window-rect`、窗口前置与前台放置、桌面截图、hold 采样）。产品代码零改动；未 reset/flash/load/eFuse/断点/内存写；未强制 CPU1；未碰稳定版/安装/真实用户数据/G030/驱动/其他工作区；未 push/合并。
- **一句话结论**：演示成功。真实 Electron 窗口在 **240,70、1440×900**、**前台可见**（`visible:true`、`foreground:true`、屏幕 1920×1080）；真实 S3 `open`/`state`/`run`/`state`/`read` 成功，窗口显示 `ESP32-S3 CC:68:C7:8D:B4:0C`、`source=openocd`、`cpu=running`、`occupancy=busy`、`[ocd] debug op=op-d4-real-run`；**debug session 真实保持打开 600 秒**（10 次每分钟采样均 `sessions=1/processes=1/command=succeeded/pidAlive=true/tcp=open`），CPU0 `resumed:true` 保持运行；10 分钟后自动 `close`，stats 全 0、pid 不存在、Tcl 端口拒绝连接，COM19 重开 `RX ready` ×3，Host/Electron 清理干净。CPU1 仍 `Unexpected OCD_ID=0`/失败，未定；不声称双核；连接期 halt/Reset cause 21 已记录，不承诺无扰。

---

## 0. 结论摘要

1. **窗口真的可见**：真实 Electron 窗口 `Skylight`（pid 25868，hwnd 3742092）被 `ShowWindow(SW_RESTORE)` + `MoveWindow` 放到 `(240,70)`、`1440×900`，`IsWindowVisible=true`、`IsIconic=false`、`GetForegroundWindow==hwnd`（`foreground:true`）；桌面截图证明它在 1920×1080 屏幕前台（Orca 窗口在其后）。4 张桌面截图 + 4 张 CDP 窗口截图见 §2。
2. **真实设备与操作**：`open op-d4-real-open` → MAC `CC:68:C7:8D:B4:0C`、CPU0 `Examination succeed`、Tcl 端口 52282、OpenOCD pid 37012；`run op-d4-real-run` → halt 后读出 `pc=0x42015a1a`、`ps=0x00060920`、`a1=0x3fcdb1a0`，`resumed:true`；`state`/`read` 同号、游标 1→4。
3. **窗口摘要（run 后）**：`设备状态 · ESP32-S3 CC:68:C7:8D:B4:0C`、`已确认`、`真实运行`、`interface=online · probe=available · target=reachable · cpu=running · firmware=unknown(image-unverified) · occupancy=busy`、`[ocd] debug op=op-d4-real-run · action=debug.run · phase=succeeded · progress=1/1 · session=openocd-debug-1 · source=openocd`。
4. **10 分钟保持**：`14:19:20.251Z → 14:29:20.267Z`（600.016 s），每 60 s 采样共 10 条：`sessions=1`、`processes=1`、`pending=0`、`command=succeeded`、`pidAlive=true`、`tcp=open`、`windowAlive=true`、`hostAlive=true`；目标全程 running（无 hold 期间 halt）。
5. **自动收尾**：`close op-d4-real-close` → `closed:true`、`occupancy:idle`、`cpu:unknown(debug-closed)`；`stats sessions/timers/listeners/processes/pending/stranded` 全 0；pid 37012 不存在；Tcl 52282 `ECONNREFUSED`；Host exit 0；dev MCP 退出；窗口进程 0；临时隔离根删除。
6. **串口/接收机**：OpenOCD 前 `RX ready` ×3；关闭后重开 COM19，`RX ready` ×3（14:29:33–14:29:42Z），无 boot log、无断开；PnP 复核 COM19/composite/MI_02 全部 OK；最终复核无 openocd/electron/skylight、无 3333/4444/6666 监听。
7. **边界**：CPU1 未定且未 halt/读 CPU1；连接期 halt `PC=0x42015A15`、`Reset cause 21 (USB UART reset)` 已锁存，归因未证明，不承诺无扰；原始 OpenOCD 日志只得到产品暴露的 4 KiB open 尾巴（1,597 B）；窗口是既有摘要快照（产品不轮询），显示值来自 22:19:14 的 run 观察，请注意 §5 的 TTL/快照说明。
8. **产品零改动**：`host/*`、`client-src/*`、`client.js`、`mcp/*`、`shell/*`、`package.json` 零 diff；只改 test-only 运行器。

---

## 1. 前置（全部通过）

| 项 | 实测 | 结果 |
|---|---|---|
| COM19 | `Status=OK`、`Present=True`、`Problem=CM_PROB_NONE`、`Service=usbser` | ✅ |
| composite | `USB\VID_303A&PID_1001\CC:68:C7:8D:B4:0C` OK，唯一 | ✅ |
| MI_02 | `Status=OK`、`Service=WinUSB`、`InfPath=oem37.inf`、`Provider=libwdi` | ✅ 未改驱动 |
| 进程 | 演示前 openocd/electron/skylight 0；3333/4444/6666 无监听 | ✅ 未杀进程 |
| 真工具 | 4,131,328 B、SHA256 `46ffe44c…d14d878`、版本 `v0.12.0-esp32-20240318`、5 脚本哈希一致 | ✅ |
| 隔离门 | `SKYLIGHT_DEBUG_OPENOCD=1`、绝对隔离 `SKYLIGHT_HOME`、绝对 `SKYLIGHT_OPENOCD_PATH`/+`SCRIPTS`；`gateProblem:null`；`PREFIX_ARGS`/`DEBUG_SIM` 未设 | ✅ |
| 串口前置 | COM19 打开成功（`# OPEN` attempt=1），`RX ready` ×3，随后关闭 | ✅ |

---

## 2. 窗口可见性证据

### 2.1 放置/前台结果（`s3-e2e.json.demo.windowPlacement`）

```json
{
  "found": true,
  "pid": 25868,
  "hwnd": 3742092,
  "title": "Skylight",
  "visible": true,
  "iconic": false,
  "foreground": true,
  "foregroundHandle": 3742092,
  "rect": { "left": 240, "top": 70, "width": 1440, "height": 900 },
  "screen": { "width": 1920, "height": 1080 }
}
```

- 放置手法（test-only，PowerShell user32）：`ShowWindow(SW_RESTORE)` → `MoveWindow(240,70,1440,900)` → `BringWindowToTop` → `AppActivate` → `SetWindowPos(HWND_TOPMOST)` + `SetForegroundWindow`（Alt 键解锁前台限制）→ `HWND_NOTOPMOST` → 读取 `IsWindowVisible/IsIconic/GetForegroundWindow/GetWindowRect`。
- 窗口为真实 Electron shell 窗口（`shell/main.mjs`），未改产品代码；隔离 `--user-data-dir`；`titleBarStyle` 等产品窗口设置未动。

### 2.2 截图（`deliverables/evidence/debug-s3-demo/`）

| 文件 | 内容 |
|---|---|
| `desktop-window-before-open.png` | 桌面截图：窗口已在前台，设备摘要空态（“设备状态 / 未发现设备 / 重试”） |
| `desktop-window-open.png` | 桌面截图：`op-d4-real-open`、`cpu=halted`、`occupancy=busy` |
| `desktop-window-run.png` | 桌面截图：`op-d4-real-run`、`cpu=running`、`occupancy=busy`（演示主画面） |
| `desktop-window-hold-end.png` | 桌面截图：10 分钟结束时窗口仍在前台，仍显示 run 摘要 |
| `window-s3-open.png` | CDP 窗口截图：open 后摘要 |
| `window-s3-device-summary.png` | CDP 窗口截图：run 后摘要（`op-d4-real-run`） |
| `window-s3-hold-end.png` | CDP 窗口截图：hold 结束时的同一快照 |
| `window-s3-after-close.png` | CDP 窗口截图：close 后窗口尚未刷新（仍显示 run 快照） |

- 桌面截图是全屏 1920×1080，可核对窗口位置/尺寸与前台；CDP 截图是窗口内容。均已人工查看。

---

## 3. 演示操作与结果

| 步骤 | operation id | 结果 |
|---|---|---|
| `open` | `op-d4-real-open` | ✅ MAC `CC:68:C7:8D:B4:0C`；CPU0 `Examination succeed`（wait 112 ms，settle 132 ms）；Tcl 52282；pid 37012；连接期 `Target halted, PC=0x42015A15`、`Reset cause (21) - (USB UART reset)`；CPU1 `Unexpected OCD_ID=00000000`/`Examination failed` → 未定；六轴 `source=openocd`、`occupancy=busy`；端点 `usb-jtag://303A:1001/<MAC>`、binding confirmed |
| `state` | MCP 自动 id `dev-mcp-openocd-13484-1` | ✅ session open、六轴 `source=openocd`、`occupancy=busy`；只读 |
| `run` | `op-d4-real-run` | ✅ `halted:true`、`resumed:true`、`targetStateUnknown:false`；`pc=0x42015a1a`、`ps=0x00060920`、`a1=0x3fcdb1a0`；Host RPC 在 42 ms 看到 running、63 ms 看到 succeeded |
| `state`/`read` | `dev-mcp-openocd-13484-2` / `-3` | ✅ 摘要 `command.operationId=op-d4-real-run`、`succeeded`、`progress=1/1`；游标 `nextCursor=4`、phases `started/progress/succeeded`、operationIds `[op-d4-real-run]`、`dropped:0` |
| **hold** | — | ✅ **600.016 s**；10 次采样全绿（§4） |
| `close` | `op-d4-real-close` | ✅ `closed:true`、`targetState:unverified`、`occupancy:idle`、`cpu:unknown(debug-closed)`；stats 全 0；pid 不存在；Tcl `ECONNREFUSED` |

- 目标在 hold 期间保持 running：run 的 `resume` 之后没有 halt/reset/run 命令；hold 只做 `stats`/`state` 只读 RPC。
- 三面同号：`op-d4-real-run` 在 Host `/rpc`、dev MCP、窗口 `[data-sh-device-summary]` 三处可见（`crossSurface` 全 true）。

---

## 4. 10 分钟保持证据

- 区间：`2026-12-18T14:19:20.251Z → 14:29:20.267Z`，请求 600000 ms，实际 600016 ms，`completed:true`、`interruptedBy:null`。
- 每 60 s 一条（`s3-e2e.json.demo.hold.samples`），共 10 条，全部：

```text
sessions=1 · processes=1 · pending=0 · command=succeeded · op=op-d4-real-run
pidAlive=true · tcp=open · windowAlive=true · hostAlive=true
```

- 运行器日志同步打印 `hold 60s` … `hold 600s`，最后 `hold completed; closing debug session`。
- 窗口在 hold 结束时（22:29:20）仍在 240,70/1440×900 前台：`desktop-window-hold-end.png`。

---

## 5. 窗口摘要文本与显示口径

### 5.1 run 后（`window.afterRun.text`，完整）

```text
设备状态 · ESP32-S3 CC:68:C7:8D:B4:0C
已确认
真实运行
Host 设备投影 2026-12-18 22:19:14
刷新设备投影
在线证据：interface=online · source=openocd · observedAt=2026-12-18 22:19:14 · validUntil=2026-12-18 22:19:44
interface=online · probe=available · target=reachable · cpu=running · firmware=unknown(image-unverified) · occupancy=busy
操作者 / 当前动作 / 阶段 / 进度 / 等待原因：未提供（批次 2）
最近设备反馈
[来源未验证] 22:19:14.445
[ocd] debug op=op-d4-real-run · action=debug.run · phase=succeeded · progress=1/1 · session=openocd-debug-1 · source=openocd
无法定位到原始片段（证据引用未提供）
最近验证：未验证（Host 无验证记录）
· 最近异常：本会话未观测到异常（不代表设备无故障）
外部编译 / IDE / 仪器：未接入
展开六轴原值与证据
```

### 5.2 hold 结束（`window.holdEnd.text`）

同一设备与 run 快照，`Host 设备投影` 时间标签为 `2026-12-18 22:29:18`；六轴行与反馈行仍是 22:19:14 的 run 观察（`cpu=running`、`occupancy=busy`、`op-d4-real-run`）。窗口没有被刷新，也没有轮询——这是 D4 §6.2 的既有“快照”设计。

### 5.3 口径与限制

- **窗口不轮询**：产品明确不新增轮询；窗口是 `devices.state.recent.feedback` 的读者。演示时在 open/run 后各点一次既有“刷新设备投影”按钮，让快照落在对应 operation id 上。
- **显示 TTL**：设备轴 TTL 为 interface 30 s、probe 10 s、target/cpu/occupancy 5 s。hold 期间没有新观察，若操作者手动刷新，axes 会显示 `unknown(stale)`；本次 hold 不刷新，窗口保持 run 时的快照（`cpu=running`/`occupancy=busy`）。Host 侧同一时刻的 `debug.openocd state` 仍是 session open、command run succeeded；目标真实保持 running。
- **截断**：既有 `maxWidth:52ch` 把反馈行在 `phase=s…` 处截断；`op-d4-real-run` 在前 52ch 内可见，完整文本以 JSON 为准（D4 §6.2 同款）。
- close 后窗口不刷新，仍显示 run 快照；Host 的 close 状态（occupancy idle）在 `devices.state`/RPC 证据里，不在窗口快照里。

---

## 6. 关闭 / 串口 / 资源

### 6.1 close（`op-d4-real-close`）

```text
closed:true · summary.state=closed · targetState=unverified · occupancy=idle
cpu=unknown(debug-closed) · firmware=unknown(image-unverified)
stats: sessions=0 timers=0 listeners=0 processes=0 pending=0 stranded=0 isolated=0
pid 37012: pidAlive=false
Tcl 52282: ECONNREFUSED（close 时 + 14:30:32Z 最终复核）
Host: host.shutdown 200 accepted=true, exit 0
dev MCP: SIGTERM 退出；窗口进程 0；临时隔离根已删除
```

### 6.2 串口

```text
serial-pre.txt（OpenOCD 前，6 s）：OPEN attempt=1，RX ready ×3，END 正常
serial-post.txt（close/清理后，12 s）：
  OPEN at=2026-12-18T14:29:33.2825667Z
  RX ready EWM22M 115200 frames= / frames=0 uart_errors=0（×3，至 14:29:42.93Z）
  END at=2026-12-18T14:29:45.2392759Z totalChars=122 disconnects=0
```

- PnP 复核：COM19 `Status=OK/Present=True/Problem=CM_PROB_NONE`；composite/MI_02 OK；无 3333/4444/6666 监听。
- 未刷写/erase/显式 reset；DTR/RTS=false；接收机在线。

### 6.3 资源采样

| 阶段 | service stats | OS |
|---|---|---|
| open-idle | sessions=1、processes=1、listeners=1、pending=0 | OpenOCD 37012；唯一监听 `127.0.0.1:52282`；pidAlive=true；Tcl 可连；窗口 4 个 Electron 进程 |
| run-issued | pending=1、processes=1 | 同上 |
| run-done | pending=0、processes=1 | 同上 |
| closed | 全 0 | pid 不存在；Tcl `ECONNREFUSED`；窗口随后关闭，最终 Electron 0 |
| 最终复核（14:30:32Z） | — | openocd/electron/skylight 0；COM19 OK；无固定端口；52282 拒绝连接 |

---

## 7. 演示运行器改动（test-only）

- `scripts/debug-d4/run-s3-phase-b.mjs` 新增：
  - `--demo`：可见窗口、在 open 前启动、`--hold-ms` 默认 600000、窗口默认 240,70,1440,900。
  - `--hold-ms <ms>`：run/read 后保持 debug session 打开，按 60 s 采样 `stats`/`state`（只读），窗口/主机意外退出即停止并报告。
  - `--window-rect x,y,w,h`、`--foreground`：PowerShell user32 放置/前台；`IsWindowVisible/IsIconic/GetForegroundWindow/GetWindowRect` 存档。
  - `desktopScreenshot`：桌面全屏截图，证明窗口真的在屏幕上。
  - 窗口启动时机：演示在 open 前；普通 Phase B 仍在 run 后。窗口刷新用既有 `[data-sh-device-refresh]`，空态用页面重载兜底。
- 产品代码零改动；未改 `client-src/`、`client.js`、`shell/`、`host/`、`mcp/`、`package.json`。
- 运行命令：

```powershell
"C:\Program Files\nodejs\node.exe" scripts\debug-d4\run-s3-phase-b.mjs `
  --demo --hold-ms 600000 `
  --out deliverables\evidence\debug-s3-demo
```

---

## 8. 未验 / 残余

1. **CPU1**：`Unexpected OCD_ID=00000000`/`Examination failed`，未定；未 halt/读 CPU1、未 reset CPU1；不声称双核。
2. **连接副作用**：`Target halted, PC=0x42015A15` + `Reset cause 21 (USB UART reset)` 已记录；归因未证明；不承诺无扰。
3. **原始日志**：只有产品暴露的 4 KiB open 尾巴（1,597 B，含 `##SKYLIGHT-OK:` + targets 表）；完整/run/close 期 OpenOCD 日志无出口。
4. **窗口显示**：既有快照、不轮询；hold 期间不刷新，axes 显示 run 时值；手动刷新会因 5 s TTL 显示 `unknown(stale)`；52ch 截断反馈行尾。均为既有显示行为，不是调试链路失败。
5. **`open.target.targets`**：真实 `targets` 表格式被按空白切分，含表头/行号 token；CPU0 检查通过，非阻塞数据形状问题。
6. **D4 既有残余**：R1/R2/R3、N1/N4/N5/N6 未变。
7. **演示范围**：一次 open/run/close + 10 分钟 hold；未做长时间多会话、并发 cancel、跨 Host 仲裁。
8. **产品 MCP 第 13 工具**：仍未通过；dev MCP 是测试工具。

---

## 9. 证据索引与入库

### 9.1 目录 `deliverables/evidence/debug-s3-demo/`

| 文件 | 内容 |
|---|---|
| `s3-e2e.json` / `s3-e2e.log` / `runner-console.txt` | 演示主证据：placement、open/run/read/hold/close、串口、资源、flags；日志含 60–600 s 的 10 条 hold 行 |
| `desktop-window-{before-open,open,run,hold-end}.png` | 桌面全屏截图（窗口前台可见性） |
| `window-s3-{open,device-summary,hold-end,after-close}.png` | 窗口内容截图 |
| `openocd-log-tail.txt` | 产品暴露的 4 KiB OpenOCD 日志 |
| `mcp-exchange.json` | dev MCP 原始交换（open/state/run/state/read/close + hold state）与 Host RPC；无 token |
| `port-process-sampling.ndjson` / `resource-sampling.json` | open-idle/run-issued/run-done/closed 逐样本 |
| `serial-pre.txt` / `serial-post.txt` | COM19 前后 `RX ready` |
| `pnp-preflight.txt` / `pnp-post.txt` / `processes-preflight.txt` / `final-residue-check.txt` | PnP/驱动/进程/端口前后 |
| `sha256-manifest.json` | 逐文件 SHA256/字节数 |
| `git-object-check-demo.txt` | `git cat-file -e HEAD:<path>` 逐文件入库证明 |

### 9.2 HEAD

- 产品基线：`775eb65`（修复 `c535d3d`，复核 `01ac830` 🟢）；本轮产品路径零 diff。
- 本报告/证据/运行器提交后的 HEAD 由 worker_done 报回；证据 manifest 与 `git-object-check-demo.txt` 在该提交后生成并随之入库。

---

## 10. 隔离与边界自证

- 未进入/连接稳定版 Host；未读写 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`%LOCALAPPDATA%\Programs\Skylight`、真实 `~/.dsh`；未覆盖安装。
- 未动 G030、其他工作区、main；未 push/合并；未 `git worktree add/prune/remove`。
- 未改驱动/注册表/PATH；未刷写/擦除/写内存/断点/eFuse/安全配置；未 reset；未强制 CPU1。
- 调试只绑 `127.0.0.1`（`bindto 127.0.0.1`、`tcl_port 0`；gdb/telnet disabled）；运行中唯一监听 `127.0.0.1:52282`；关闭后拒绝连接。
- 只回收自己 spawn 的进程：Host `host.shutdown` exit 0；OpenOCD 由适配器 `shutdown` 正常退出；窗口由运行器关闭；未按映像名扫、未杀未知进程。
- 隔离根为 `os.tmpdir()` 下绝对路径，已删除；`HOME/APPDATA/LOCALAPPDATA/TEMP` 重定向；`IO_WORKBENCH_SHELL_SPAWN=never`。
