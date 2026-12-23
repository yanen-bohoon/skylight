# 真实串口补测（item 92）自测记录

- **结论**：🟢 **COM20 真实串口链路已验证**（3 次真实在线窗口，写 `hello` 7 字节成功、读回 TX+RX、在线 tail 命中退出 0、close 成功）；🟡 **COM19 会话已按要求挂上，但观察期内设备未上线，未取得真实收发**（PnP 最后到达 2026-12-16 14:31:29）。
- **分支**：`serial-real-verify`（从 `main` 切出；本 worktree 唯一新增为本文件）
- **基线 / merge-base(main, HEAD)**：`1bcd7ac`（任务卡指定基线；测试期间 `main` 已被其他工作推进到 `5badddc`，本分支仍以 `1bcd7ac` 为父提交，`git merge-base main HEAD` 仍为 `1bcd7ac`）
- **交付提交**：提交后由 `git log -1` 给出；本文件与提交同体
- **现场补充**：owner 告知 COM19/COM20 上的 ESP32 类设备「每 5 分钟在线几秒钟」，并要求直接挂这两个口的间歇设备会话测试；本次按此执行。

## 一、环境与隔离

| 项 | 值 |
|---|---|
| 主机 | Windows 10 企业版 LTSC 10.0.19044（Build 19044，`DESKTOP-2R8PTOK`） |
| Node | `C:\Program Files\nodejs\node.exe` v24.15.0 |
| 执行壳 | WSL2（`6.18.40.1-microsoft-standard-WSL2`）；仅作命令入口，串口由 Windows Node 打开 |
| 仓库 worktree | `C:\Users\<user>\orca\workspaces\dsh-io-workbench\eelpout` |
| 隔离根 | `C:\Users\<user>\AppData\Local\Temp\item92-serial-verify-20261218`（文中记为 `<ISO>`） |
| `SKYLIGHT_HOME` | `<ISO>\skylight-home` |
| `HOME` / `USERPROFILE` | `<ISO>\home` |
| `LOCALAPPDATA` | `<ISO>\LocalAppData` |
| `APPDATA` | `<ISO>\AppDataRoaming` |
| `TEMP` / `TMP` | `<ISO>\temp`（CLI 拉起宿主时会再落到 `%LOCALAPPDATA%\Temp` = `<ISO>\LocalAppData\Temp`） |
| 宿主壳 | `IO_WORKBENCH_SHELL_SPAWN=never`（不拉起 Electron 壳；实测无 electron 进程、宿主无子进程） |
| `DSH_*` | 未设置；WSLENV 只白名单传隔离变量，宿主进程内实测 `DSH_* = []` |

隔离效果（只读核对，清理后复查仍然成立）：

- 真实 `%LOCALAPPDATA%\skylight` 的 `LastWriteTime` 仍为 `2026-12-17 09:44:54`；真实 `%LOCALAPPDATA%\skylight-cli` 不存在。
- 真实 `%APPDATA%\Skylight` 的 `LastWriteTime` 仍为 `2026-12-17 09:44:54`。
- 隔离 `HOME` 下没有 `.dsh`；未对真实 `~/.dsh` 发起任何读写（现场 DSH/Orca 自身在 08:42–08:46 写了自己的 startup 日志/settings，与本测试无关）。
- 测试期间没有安装/替换 Skylight，没有启动或关闭 DSH/Orca/桌面端，没有触碰真实 SSH 档案/凭据。

## 二、设备发现（Windows PnP）

首次探测（Windows 本地时间，+08:00）`2026-12-18 08:40:16`：

- `Get-PnpDevice -PresentOnly -Class Ports`：CIM 查询无任何匹配项（当前没有任何 Ports 设备在线）。
- `Get-PnpDevice -Class Ports`（含非在线）中的目标设备：

| 名称 | Status | Present | InstanceId（PnP） |
|---|---|---|---|
| USB 串行设备 (COM20) | Unknown | False | `USB\VID_303A&PID_1001&MI_00\7&1B84EADD&0&0000` |
| USB 串行设备 (COM19) | Unknown | False | `USB\VID_303A&PID_1001&MI_00\7&2A87C208&0&0000` |

- VID/PID `303A:1001` 对应 `host/port-catalog.js` 的 `ESP32 USB Serial/JTAG`（native）。
- `Win32_SerialPort` 为空；`[System.IO.Ports.SerialPort]::GetPortNames()` 为空。

按任务要求做 10 次 × 5s 轮询，每次结果均为「COM19/COM20 都 `Status=Unknown Present=False`，`GetPortNames()` 空」：

| 次数 | 时间（+08:00） | PRESENT_MATCH | 在线 Ports |
|---|---|---|---|
| 1 | 08:40:25 | 0 | 无 |
| 2 | 08:40:33 | 0 | 无 |
| 3 | 08:40:41 | 0 | 无 |
| 4 | 08:40:48 | 0 | 无 |
| 5 | 08:40:55 | 0 | 无 |
| 6 | 08:41:02 | 0 | 无 |
| 7 | 08:41:09 | 0 | 无 |
| 8 | 08:41:16 | 0 | 无 |
| 9 | 08:41:24 | 0 | 无 |
| 10 | 08:41:31 | 0 | 无 |

补充轮询（08:43:28–08:44:59，12 次）：PnP 仍每次都查不到在线 Ports；但宿主在 08:43:35.541–08:43:37.022 捕获到一次真实在线窗口（见第五节）——**PnP 轮询周期错过了这次几秒级的枚举**，宿主 250ms 的设备存在性轮询没有错过。

在线窗口的 PnP 直接证据（08:53:35 与 08:58:35 两次窗口，PnP watcher 200ms 轮询捕获）：

```text
2026-12-18 08:53:35.570 PORTS=COM20
2026-12-18 08:53:35.570 DEV status=OK present=True class=Ports name=USB 串行设备 (COM20) instance=USB\VID_303A&PID_1001&MI_00\7&1B84EADD&0&0000
2026-12-18 08:53:37.432 PORTS=（空）
2026-12-18 08:58:35.675 PORTS=COM20
2026-12-18 08:58:35.675 DEV status=OK present=True class=Ports name=USB 串行设备 (COM20) instance=USB\VID_303A&PID_1001&MI_00\7&1B84EADD&0&0000
2026-12-18 08:58:37.617 PORTS=（空）
```

（08:58:35 这次到达时 `serial-log-3` 已于 08:54:01 UTC 关闭，因此只作 PnP 周期证据，未采集会话数据。）

PnP 设备属性（只读）也记录了同样的到达/移除时刻：

```text
COM20: DEVPKEY_Device_LastArrivalDate = 2026/12/18 8:53:35
       DEVPKEY_Device_LastRemovalDate = 2026/12/18 8:53:37
COM19: DEVPKEY_Device_LastArrivalDate = 2026/12/16 14:31:29
       DEVPKEY_Device_LastRemovalDate = 2026/12/16 14:58:28
```

即：本次观察期内 COM20 反复到达/移除；**COM19 自 2026-12-16 14:31 之后没有到达记录**。

## 三、CLI 帮助与实际命令口径

`scripts/serial-cli.mjs --help` 没有专门的 help 语义：它被当作未知命令，打印 USAGE 并退出 64。原始输出：

```text
$ node scripts/serial-cli.mjs --help
usage: serial-cli.mjs <status|open|close|read|write|ssh-open|ssh-write|ssh-exec|tail|flash|host status|open|remember> [--flag value]
EXIT=64
```

- 无参数同样打印 USAGE、退出 64。
- `host --help` / `host`：打印 `usage: serial-cli.mjs host <status|open|remember> [--app desktop] [--wait seconds] [--path exe] [--yes] [--ask always]`，退出 64。
- `tail --help` / `open --help`：被当作已知动作处理；宿主未启动时输出 `host-not-running` JSON 并退出 3。**没有逐子命令 `--help`。**
- 实际动作名：`status|open|close|read|write|ssh-open|ssh-write|ssh-exec|tail|flash`；`host status|open|remember`。**没有 `list`、没有 `ssh-close`。**
- 本次用到的参数口径（以源码/帮助为准）：
  - `open --port <COM> --baud <n> [--presence-policy strict|intermittent --stable-id <pnpId>]`
  - `read --session <id> [--limit n] [--cursor n]`
  - `write --session <id> --data <text>`
  - `tail --session <id> --pattern <text> [--mode regex|substring] [--timeout ms] [--max n]`（`--timeout` 默认 6h、上限 7 天；0/负数/非数字直接报错）
  - `close --session <id>`

## 四、宿主启动（隔离）

- `host remember --yes`（00:42:49 UTC）只写入隔离 `<ISO>\LocalAppData\skylight-cli\launcher.json`：`appPath` 指向本 worktree 的 `app\main.mjs`，`askBeforeLaunch:false`。
- 00:42:58 UTC `status` 触发按记住的选择自动拉起独立主机：

```text
[host] 宿主没在运行，已按记住的选择启动独立主机（http://127.0.0.1:49357），继续执行 status。
{"ok":true,"action":"status","sessions":[]}
EXIT=0
```

- 宿主 pid **37556**，命令行 `"C:\Program Files\nodejs\node.exe" ...\eelpout\app\main.mjs --shell=auto`；无子进程、无 electron 进程。
- 接头文件 `<ISO>\skylight-home\skylight\host-37556-nlboszol.json`（token 已脱敏），`host.lock.json` 的管道 `\\.\pipe\skylight.f12a82af9ee2`。

## 五、COM20 命令时间线与真实输出

时间为 UTC；Windows 本地为 +08:00。所有命令都在上述隔离环境执行，CLI 自动连到隔离宿主。

### 5.1 离线时的 status 与严格 open

```text
00:43:13 status
{"ok":true,"action":"status","sessions":[]}
EXIT=0

00:43:13 open --port COM20 --baud 115200
{"ok":false,"error":{"code":"port/not-found","message":"Opening COM20: File not found","details":{"cause":"PortOpenFailed"}}}
EXIT=1

00:43:14 open --port COM19 --baud 115200
{"ok":false,"error":{"code":"port/not-found","message":"Opening COM19: File not found","details":{"cause":"PortOpenFailed"}}}
EXIT=1
```

说明：设备不在线时，严格 open 立即失败并返回真实 `port/not-found`（退出码 1），没有伪造成功。

### 5.2 间歇会话（COM20）

按 owner「每 5 分钟在线几秒钟」的说明，使用间歇会话挂住设备唤醒：

```text
00:43:21 open --port COM20 --baud 115200 --presence-policy intermittent --stable-id 'USB\VID_303A&PID_1001&MI_00\7&1B84EADD&0&0000'
{"ok":true,"action":"open","session":{"id":"serial-log-3", ... "state":"open","presence":"offline","path":"COM20","baudRate":115200,"stableId":"USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000","presencePolicy":"intermittent","lastSeen":null,"offlineSince":1797554601966,"reconnectAttempt":0}}
EXIT=0
```

返回为 `open`（宿主公开状态），`presence=offline`，即等待设备；不是失败。

### 5.3 第一次真实在线窗口（08:43:35.541–08:43:37.022 本地）

宿主自动重连成功并写入真实设备输出。`read` 原样返回（00:45:09 UTC）：

```json
{"ok":true,"action":"read","sessionId":"serial-log-3","totalLines":7,"cursor":0,"nextCursor":7,"lines":[
 {"text":"设备重新上线，路径 COM20 → COM20","hostTime":1797554615541,"source":"agent","kind":"presence","eventKind":"online"},
 {"text":"INFO - thermal: counter=0 VDD=3.267V die=18.2C max=24.6C min=11.1C avg=15.9C hot=(48,16) crc=OK","hostTime":1797554616794},
 {"text":"INFO - thermal: no changed tiles","hostTime":1797554616821},
 {"text":"INFO - tev: seq=0 mode=0x10 peak_raw=743 max=7.90dBmV pps=38250 pulses=765 bat=1677mV hint=0 severity=normal","hostTime":1797554616921},
 {"text":"INFO - tev: sent msg_id=492 packets=1","hostTime":1797554617009},
 {"text":"INFO - sleep: awake=2020 ms, until alarm=297979 ms, next tick=288, skipped=0","hostTime":1797554617010},
 {"text":"设备离线，等待重新出现","hostTime":1797554617022,"source":"agent","kind":"offline"}]}
EXIT=0
```

这一窗口内 `write` 时设备已再次离线，如实失败：

```text
00:45:10 write --session serial-log-3 --data $'hello\r\n'
{"ok":false,"error":{"code":"device/offline","message":"Session serial-log-3 is waiting for the device to come back"}}
EXIT=1
```

`tail --pattern hello --timeout 3000 --max 1`：无输出、退出码 **2**（3 秒内无匹配；设备离线时没有可匹配的新数据帧）。

### 5.4 第二次真实在线窗口（08:48:35.761–08:48:37.018 本地，约 1.26s）

设备按自身日志 `until alarm=297979 ms` 在约 4 分 58 秒后再次唤醒。宿主在 00:48:35.795 更新 `lastSeen`；随后自动完成 read → write → read：

```text
00:48:35.863 read --session serial-log-3 --limit 200
{"ok":true,...,"totalLines":8,...,"lines":[ ... 前 7 条同上，新增:
 {"text":"设备重新上线，路径 COM20 → COM20","hostTime":1797554915761,"source":"agent","kind":"presence","eventKind":"online"}]}
EXIT=0

00:48:36.340 write --session serial-log-3 --data $'hello\r\n'   （TX 落盘 hostTime 1797554916774 = 00:48:36.774）
{"ok":true,"action":"write","sessionId":"serial-log-3","bytesWritten":7}
EXIT=0

00:48:36.824 read --session serial-log-3 --limit 200
{"ok":true,...,"totalLines":15,...,"lines":[
 ... 前 8 条同上,
 {"text":"hello","hostTime":1797554916774,"source":"human","kind":"tx","direction":"tx"},
 {"text":"INFO - thermal: counter=0 VDD=3.267V die=18.2C max=24.5C min=11.1C avg=15.9C hot=(48,21) crc=OK","hostTime":1797554916793},
 {"text":"INFO - thermal: no changed tiles","hostTime":1797554916820},
 {"text":"INFO - tev: seq=0 mode=0x10 peak_raw=750 max=8.37dBmV pps=35400 pulses=708 bat=1664mV hint=0 severity=normal","hostTime":1797554916919},
 {"text":"INFO - tev: sent msg_id=493 packets=1","hostTime":1797554917008},
 {"text":"INFO - sleep: awake=2022 ms, until alarm=297977 ms, next tick=289, skipped=0","hostTime":1797554917010},
 {"text":"设备离线，等待重新出现","hostTime":1797554917018,"source":"agent","kind":"offline"}]}
EXIT=0
```

**这是完整真实往返**：`write` 7 字节（`hello\r\n`）成功，`read` 在同一缓冲里看到 TX `hello` 与随后 5 条真实 RX 行，说明串口写路径与设备→宿主读路径都通。

### 5.5 第三次真实在线窗口（08:53:35.651–08:53:37.016 本地，约 1.37s）

同一间歇会话第三次自动重连；`write` 再次成功，事后 `read` 完整取到本轮 TX+RX：

```text
00:53:36.081 write --session serial-log-3 --data $'hello\r\n'（TX hostTime 1797555216367 = 00:53:36.367）
{"ok":true,"action":"write","sessionId":"serial-log-3","bytesWritten":7}
EXIT=0

00:53:36.412 read -> totalLines 17（含 online 与 TX）EXIT=0
00:53:51 read --session serial-log-3 --limit 200 -> totalLines 23 EXIT=0

第三窗口 RX（hostTime 1797555216787/16812/16913/17001/17002）：
INFO - thermal: counter=0 VDD=3.268V die=18.3C max=24.1C min=11.2C avg=16.0C hot=(48,20) crc=OK
INFO - thermal: no changed tiles
INFO - tev: seq=0 mode=0x10 peak_raw=756 max=8.78dBmV pps=40600 pulses=812 bat=1616mV hint=0 severity=normal
INFO - tev: sent msg_id=494 packets=1
INFO - sleep: awake=2020 ms, until alarm=297979 ms, next tick=290, skipped=0
```

第三次窗口再次证明：写成功（`bytesWritten:7`）、读回本轮真实数据、掉线后日志保留且下一次唤醒继续追加。

### 5.6 真实在线 tail

在第一次窗口后、第二次窗口前启动：

```text
00:46:30 tail --session serial-log-3 --pattern INFO --timeout 600000 --max 3
...
INFO - thermal: counter=0 VDD=3.267V die=18.2C max=24.5C min=11.1C avg=15.9C hot=(48,21) crc=OK
INFO - thermal: no changed tiles
INFO - tev: seq=0 mode=0x10 peak_raw=750 max=8.37dBmV pps=35400 pulses=708 bat=1664mV hint=0 severity=normal
TAIL_EXIT=0（00:48:36 UTC）
```

尾流在窗口内等到 3 条匹配行后立即关闭并退出 0；与 `lines.ndjson` 中 `hostTime` 1797554916793/16820/16919 三条逐字一致。设备随后离线，tail 已按 `--max 3` 正常结束，不存在永久流。

### 5.7 close

```text
00:54:01 close --session serial-log-3
{"ok":true,"action":"close","sessionId":"serial-log-3","closed":true}
EXIT=0
```

### 5.8 持久化证据

关闭后隔离存储中确实落下了真实数据（删除隔离目录前的最后读数）：

- `lines.ndjson.gz` 627 bytes（解压 **23 行**，含三段 online/offline、两次 TX `hello`、15 条 RX INFO）；`lines.ndjson.gz.index.json` 记录 `totalBytes:2162`。
- `raw.bin` **1059 bytes = 3 × 353**（三次在线窗口的 RX 原始字节），`raw.meta.json`：`streamBytes:1059, persistedBytes:1059, lostBytes:0, lostChunks:0, gaps:[]`。
- `raw.index.ndjson` 1738 bytes；`meta.json`：`{"sessionId":"serial-log-3","kind":"serial","path":"COM20","baudRate":115200,...}`。
- `ssh/host-audit.json` 记录两次真实写审计：

```json
{"at":1797554916776,"actor":"agent","clientKind":"cli","sessionId":"serial-log-3","action":"serial.write","outcome":"succeeded","code":null}
{"at":1797555216368,"actor":"agent","clientKind":"cli","sessionId":"serial-log-3","action":"serial.write","outcome":"succeeded","code":null}
```

- 两次严格 open 失败留下的 `serial-log-1`/`serial-log-2` 是空日志目录（0 字节），没有写入伪造数据。

## 六、COM19 间歇会话

按 owner 要求两个口都挂间歇会话：

```text
00:49:07 open --port COM19 --baud 115200 --presence-policy intermittent --stable-id 'USB\VID_303A&PID_1001&MI_00\7&2A87C208&0&0000'
{"ok":true,"action":"open","session":{"id":"serial-log-4", ... "state":"open","presence":"offline","path":"COM19","baudRate":115200,"stableId":"USB\\VID_303A&PID_1001&MI_00\\7&2A87C208&0&0000","presencePolicy":"intermittent","lastSeen":null,...}}
EXIT=0
```

离线状态下的 read/write（00:54:36–00:54:37 UTC）：

```text
read  --session serial-log-4 --limit 50 -> {"ok":true,...,"totalLines":0,"lines":[]} EXIT=0
write --session serial-log-4 --data $'hello\r\n' -> {"ok":false,"error":{"code":"device/offline",...}} EXIT=1
read  --session serial-log-4 --limit 50 -> {"ok":true,...,"totalLines":0,"lines":[]} EXIT=0
```

观察窗口：00:49:07 挂上会话，00:58:56 关闭；覆盖了 08:53:35 与 08:58:35 两个 COM20 唤醒周期。全程 `tail --session serial-log-4 --pattern INFO --timeout 900000 --max 5` 在等，未命中任何行；清理时该进程被终止（wrapper 记录 `TAIL19_EXIT=255`，这是强制终止产物，不是 CLI 自然超时）。期间宿主状态始终 `presence=offline, lastSeen=null, reconnectAttempt=0`，PnP 轮询也没有 COM19 上线。结合 PnP 的 `LastArrivalDate=2026/12/16 14:31:29`、`LastRemovalDate=2026/12/16 14:58:28`，判断本次观察期内 COM19 设备没有上电/枚举，**COM19 的真实 open/read/write/tail 未验证**（不是伪造成功）。

## 七、间歇掉线/恢复现象汇总

- 设备在线窗口本身约 **1.3–1.5 秒**（以下为 Windows 本地 +08:00）：COM20 三次窗口分别为 08:43:35.541–08:43:37.022（约 1.48s）、08:48:35.761–08:48:37.018（约 1.26s）、08:53:35.651–08:53:37.016（约 1.37s）；与设备自报 `until alarm≈298s`（约 5 分钟）一致。
- 掉线不是会话错误：`state` 保持 `open`，`presence` 从 `online` 变为 `offline`，日志里写入 `设备离线，等待重新出现`；设备回来时写入 `设备重新上线，路径 COM20 → COM20`，宿主自动重新打开端口并继续读。
- 掉线期间 `write` 如实失败 `device/offline`（退出码 1），`tail` 如实超时（退出码 2）；没有把离线当成功。
- 在线窗口内 `write` 成功（`bytesWritten:7`，退出码 0），`read` 看到 TX+RX，`tail` 流式命中（退出码 0）。
- PnP 的到达/移除时间与宿主 `lastSeen/offlineSince` 一致（均换算为 Windows 本地 +08:00：第三窗口 08:53:35.570 到达、08:53:37.432 移除；宿主 lastSeen 08:53:37.002、offlineSince 08:53:37.016）。

## 八、未验证项

1. **COM19 真实收发**：观察期内设备从未上线（见第六节），未取得真实 open/read/write/tail；会话 `serial-log-4` 已关闭。
2. **普通（strict）open 在线成功**：两次 strict open 都在设备离线时执行，返回 `port/not-found`；在线窗口使用的是间歇会话（owner 指定方式），没有在设备在线的一瞬间单独执行 strict open。因此「strict open 成功」未单独验证；但同一 COM20 端口的真实打开/读/写/关已由间歇会话完成。
3. 未验证 COM19 的固件身份与波特率兼容性（设备未上线）。

## 九、清理与红线声明

- 00:54:01 UTC `close --session serial-log-3` → `{"ok":true,...,"closed":true}`，退出码 0。
- 00:58:56 UTC `close --session serial-log-4` → `{"ok":true,...,"closed":true}`，退出码 0；随后 `status` → `{"ok":true,"action":"status","sessions":[]}`，退出码 0。
- 停止本次测试自己的 watcher/tail 进程（PID 63660/14224/67744/22444），逐个确认 `gone`。
- 停止自己拉起的宿主 **PID 37556**（先核对命令行含 `eelpout\app\main.mjs`），确认进程消失；无子进程、无 electron 进程残留。
- 删除隔离目录 `C:\Users\<user>\AppData\Local\Temp\item92-serial-verify-20261218`，确认 `verified gone`；删除 `/tmp/item92-*` 临时脚本与日志。
- 复查真实存储：`%LOCALAPPDATA%\skylight` 与 `%APPDATA%\Skylight` 的 mtime 仍是 `2026-12-17 09:44:54`；`%LOCALAPPDATA%\skylight-cli` 不存在；真实 `~/.dsh` 未被本测试读写。
- 未安装/替换 Skylight，未杀 DSH/Orca，未碰真实凭据/SSH 档案，未 push、未开 PR，未修改产品代码/测试/1B WIP。

## 十、文件清单

| 文件 | 变化 |
|---|---|
| `deliverables/U-真实串口补测-自测记录.md` | 本记录（分支唯一新增） |

测试用的临时脚本、隔离目录、watcher 日志均在交回前删除；未修改产品代码/测试/其他交付物；未 push、未开 PR；未碰 1B WIP。
