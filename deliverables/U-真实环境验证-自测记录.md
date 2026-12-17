# U-真实环境验证 · 自测记录（item 88 收尾）

- 日期：2026-12-17
- 分支：`real-env-verify`（从 `main` `65cd465` 切出；`git merge-base main HEAD` = `65cd465`）
  - 注：交回时 `main` 已前进到 `2b826000`（其他批次合入），本分支基点未变，`merge-base` 仍为 `65cd465`。
- 验证范围：真实串口、真实 SSH、Windows 一次性存储迁移冒烟
- 环境：Windows 10 企业版 LTSC 10.0.19044（x64）/ PowerShell 5.1.19041.7291 / Windows Node v24.15.0 / Python 3.11.4 / esptool v5.7.0 / frpc 0.69.0（`C:\ProgramData\OmniHost\frp\frpc.exe`）
- 隔离根目录：`C:\Users\Administrator\AppData\Local\Temp\skylight-real-env-verify`（下称 `T`；测试结束后保留，未写入仓库）
- 结论：**SSH 链路通过；存储迁移冒烟通过（含幂等与真实目录核对）；串口因本机当前无在线设备，记录证据后跳过**。未改业务代码/测试，未写入/修改真实 `~/.dsh`、`%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`（仅读取元数据与哈希做前后核对），未 push。

## 1. 环境隔离预检（先证隔离，再跑任何宿主）

所有 Node 宿主/CLI 调用都显式设置下列环境变量，并删除 `DSH_HOME`、`IO_WORKBENCH_HOME`、`DSH_SERIAL_*` 覆盖项：

| 变量 | 串口/SSH/迁移测试取值 |
|---|---|
| `HOME` / `USERPROFILE` | `T\<场景>\home` |
| `LOCALAPPDATA` | `T\<场景>\local` |
| `APPDATA` | `T\<场景>\appdata`（额外隔离，防止 Electron/用户态路径落真实 `%APPDATA%`） |
| `SKYLIGHT_HOME` | `T\<场景>\sky` |
| `IO_WORKBENCH_SHELL_SPAWN` | `never`（禁止 `--shell=auto` 起 Electron 窗） |

预检命令（迁移场景）：

```text
node T\work\iso-probe.mjs C:\Users\Administrator\orca\workspaces\dsh-io-workbench\swordtail
```

输出（节选）：

```json
{
  "platform": "win32",
  "node": "v24.15.0",
  "env": {
    "USERPROFILE": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\home",
    "HOME": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\home",
    "LOCALAPPDATA": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\local",
    "SKYLIGHT_HOME": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\sky",
    "DSH_HOME": null
  },
  "resolved": {
    "homedir": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\home",
    "hostDirectory": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\sky\\skylight",
    "storageRoot": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\sky",
    "sshDir": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\sky\\ssh",
    "legacyRoot": "C:\\Users\\Administrator\\AppData\\Local\\Temp\\skylight-real-env-verify\\mig\\home\\.dsh\\storages\\io-workbench"
  }
}
```

结论：Windows Node 的 `os.homedir()`、`resolveHostDirectory()`、`resolveStorageRoot()`、`resolveLegacyStorageRoot()` 全部落在临时目录；不满足该前提就不会继续。串口/SSH 场景用同样方法各自预检，`homedir` 均为 `T\serial\home` / `T\ssh\home`。

真实目录基线（迁移冒烟前，17:22 +08:00 左右）：`~/.dsh/storages/io-workbench` 1,242 个文件；`%LOCALAPPDATA%\skylight` 0 个顶层条目；`%APPDATA%\Skylight` 20 个顶层条目；DSH 进程 6 个（PID 31516/51768/63896/67220/67224/67316）。

## 2. 真实串口（跳过：无在线设备）

### 2.1 设备发现证据

Windows PnP / 系统枚举（`Get-PnpDevice -Class Ports -PresentOnly`、`Win32_SerialPort`、pyserial、SERIALCOMM 注册表）一致显示**当前没有任何在线串口设备**：

```text
PRESENT_PORTS_COUNT=0
WIN32_SERIALPORT_COUNT=0
PYSERIAL_COUNT=0
HKLM\HARDWARE\DEVICEMAP\SERIALCOMM：PROP_COUNT=0
esptool v5.7.0（已安装，但无端口可操作）
```

`Get-PnpDevice -Class Ports` 共 18 条历史/离线记录，`Status` 全部为 `Unknown`（非 `OK`，即设备当前不在线）。任务卡提到的 COM20 对应：

```text
FriendlyName : USB 串行设备 (COM20)
InstanceId   : USB\VID_303A&PID_1001&MI_00\7&1B84EADD&0&0000
Status       : Unknown
```

即：历史上确有 ESP32（VID_303A / PID_1001）记录，但**本次验证时不在线**；未假定 COM20 可用。

### 2.2 CLI 链路（隔离环境，`T\serial`）

| 命令 | 输出 | 退出码 |
|---|---|---:|
| `node scripts\serial-cli.mjs host open --wait 20` | `{"ok":true,"launched":true,"host":{"running":true,"url":"http://127.0.0.1:59275","pid":22976}}` | 0 |
| `... status` | `{"ok":true,"action":"status","sessions":[]}` | 0 |
| `... list` | stderr：`usage: serial-cli.mjs <status\|open\|close\|read\|write\|ssh-open\|ssh-write\|ssh-exec\|tail\|flash\|host status\|open\|remember> [--flag value]` | 64 |
| `... open --port COM20 --baud 115200` | `{"ok":false,"error":{"code":"port/not-found","message":"Opening COM20: File not found","details":{"cause":"PortOpenFailed"}}}` | 1 |
| `... status`（open 失败后） | `{"ok":true,"action":"status","sessions":[]}` | 0 |

宿主独立性确认（CLI 自动拉起）：

```text
HOST PID 22976
CommandLine = "C:\Program Files\nodejs\node.exe" C:\Users\Administrator\orca\workspaces\dsh-io-workbench\swordtail\app\main.mjs --shell=auto
发现文件 = T\serial\sky\skylight\host-22976-t3lheyvx.json
锁管道   = \\.\pipe\skylight.40596d7ddc3d（由临时 home 哈希派生）
```

- 拉起的是独立主机 `app/main.mjs`，不是 DSH 桌面端；DSH 6 个 PID 全程未变。
- `list` 不是当前 CLI 的命令（`KNOWN_ACTIONS` 无 `list`）；串口清单以 2.1 的 PnP/pyserial 枚举为准。
- `open` 返回干净的 `port/not-found`，未崩溃、未残留会话。

收尾：通过 `/rpc host.shutdown`（root token，`client.kind=shell`）关闭宿主：

```text
{"status":200,"body":{"ok":true,"value":{"accepted":true,"total":0}}}
HOST_ALIVE=False；发现目录剩余条目=0
```

### 2.3 串口结论

**跳过真实 `open → write → read → close`**：本机当前无在线串口设备（见 2.1）。已实际执行 `status`、`list`（不支持）、`open COM20`（干净失败）与宿主的自动拉起/关闭；未对任何真实设备做写操作，未伪造数据。

## 3. 真实 SSH（通过）

### 3.1 隧道发现与自启

验证前 `127.0.0.1:12222` 未监听；系统已有 3 个 frpc 进程（PID 2832 OmniHost、12032 `2M监控系统-一键访问`、13716 magpie），均保留不动。

`C:\Users\Public\frpc.exe` 不存在（任务卡里的路径在本机没有该二进制），改用同配置可用的 `C:\ProgramData\OmniHost\frp\frpc.exe`（v0.69.0）启动**自己的** visitor：

```text
frpc.exe -c C:\Users\Public\dsh-frpc.ini
STARTED_PID=4812
TUNNEL_UP_AFTER_MS=250
TUNNEL_UP=True
AFTER_FRPC=2832,4812,12032,13716
```

frpc 日志新增（未含 token/sk）：

```text
2026-12-17 17:19:26.677 [I] start frpc service for config file [C:\Users\Public\dsh-frpc.ini] with aggregated configuration
2026-12-17 17:19:26.721 [I] [client/service.go:328] [94ccf5517efd7724] login to server success, get run id [94ccf5517efd7724]
2026-12-17 17:19:26.722 [I] [visitor/visitor_manager.go:180] visitor added: [ssh_mac_visitor]
```

未使用桌面 `停止访问.bat`（它会 `taskkill /f /im frpc.exe`，会误杀 OmniHost/Magpie 的隧道）；只按 PID 4812 停止自己启动的进程（见 3.4）。

### 3.2 端点独立校验

先用 Windows OpenSSH 独立确认隧道与密钥（`UserKnownHostsFile=NUL`，并使用隔离的 `USERPROFILE`，不写真实 known_hosts）：

```text
ssh.exe -i C:\Users\Administrator\.ssh\mac_id_ed25519 -p 12222 \
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o BatchMode=yes \
  -o ConnectTimeout=10 a001@127.0.0.1 "echo SSH-ENDPOINT-OK; uname -a; whoami"
```

输出：

```text
SSH-ENDPOINT-OK
Darwin 001deMac-Studio.local 24.6.0 Darwin Kernel Version 24.6.0: Mon Jul 14 11:30:40 PDT 2025; root:xnu-11417.140.69~1/RELEASE_ARM64_T6041 arm64
a001
EXIT=0
```

### 3.3 CLI SSH 链路（隔离环境，`T\ssh`）

宿主直接以 `node app\main.mjs --shell=never` 启动（PID 9112，发现文件在 `T\ssh\sky\skylight\host-9112-mcvzdnun.json`），CLI 命令如下：

| 命令 | 输出（节选） | 退出码 |
|---|---|---:|
| `... status` | `{"ok":true,"action":"status","sessions":[]}` | 0 |
| `... ssh-open --host 127.0.0.1 --port 12222 --user a001 --identity-file C:\Users\Administrator\.ssh\mac_id_ed25519` | `{"ok":true,"action":"ssh-open","session":{"id":"ssh-1","sessionType":"ssh","name":"a001@127.0.0.1:12222 #1","state":"open","transport":"ssh","identityFile":"C:\\Users\\Administrator\\.ssh\\mac_id_ed25519",...}}` | 0 |
| `... ssh-exec --session ssh-1 --command "echo SKYLIGHT-OK; uname -a; whoami"` | `{"ok":true,"action":"ssh-exec","sessionId":"ssh-1","stdout":"...SKYLIGHT-OK\nDarwin 001deMac-Studio.local 24.6.0 ... arm64\na001...","stderr":"","exitCode":0,"exitCodeKnown":true,"completion":"sentinel","stdoutComplete":true}` | 0 |
| `... ssh-close --session ssh-1` | stderr：CLI usage（当前构建没有 `ssh-close` 命令名） | 64 |
| `... close --session ssh-1` | `{"ok":true,"action":"close","sessionId":"ssh-1","closed":true}` | 0 |
| `... status`（close 后） | `{"ok":true,"action":"status","sessions":[]}` | 0 |

`ssh-exec` 的完整 stdout 还包含远端提示符与 sentinel 标记，关键结果为：`SKYLIGHT-OK`、`Darwin 001deMac-Studio.local 24.6.0 ... RELEASE_ARM64_T6041 arm64`、`a001`、`exitCode:0`、`stdoutComplete:true`。

收尾：`/rpc host.shutdown` 返回 `{"status":200,"body":{"ok":true,"value":{"accepted":true,"total":0}}}`，宿主 PID 9112 退出，发现目录剩余条目=0，宿主 stderr 为空。

### 3.4 只停止自己启动的 frpc

```text
BEFORE_STOP=2832,4812,12032,13716
STOPPING_OWN_FRPC=4812
OWN_ALIVE=False
TUNNEL_STILL_UP=False
AFTER_STOP=2832,12032,13716
```

只按 PID 4812 停止；OmniHost / 2M / magpie 的 frpc PID 与运行状态未变、未杀 DSH 或 Orca。

### 3.5 SSH 结论

**通过**：真实隧道（stcp visitor → `127.0.0.1:12222`）、真实 Mac Studio（Darwin 24.6.0 arm64）、用户 `a001`、真实密钥；CLI `ssh-open → ssh-exec → close` 全链路退出码与输出均符合预期。`ssh-close` 命令名不存在（当前 CLI 用 `close --session`），已如实记录。

## 4. Windows 一次性存储迁移冒烟（通过）

### 4.1 隔离与样例数据

- `HOME`/`USERPROFILE` = `T\mig\home`；`LOCALAPPDATA` = `T\mig\local`；`SKYLIGHT_HOME` = `T\mig\sky`；`APPDATA` = `T\mig\appdata`。
- 旧源样例：`T\mig\home\.dsh\storages\io-workbench\{ssh,logs}`，5 个文件（含嵌套 `logs/archive/` 与 UTF-8 中文）：

| 文件（相对旧源） | 大小 | sha256（迁移前） |
|---|---:|---|
| `ssh/ssh-profiles.json` | 104 | `8c8908f7cab0c2c7e4d72e0997d1cf1d465e71ae0ecf526c08c1ff1fef984a0d` |
| `ssh/host-keys.json` | 91 | `e3ff0d6edd4825153f1a359dcba10ff9083703cdcc1fbe7ffb52c3196ba79af9` |
| `ssh/notes.txt` | 53 | `8f0a2c5f1095f73af72e5295cd37575b5138141287df9a91fbe126777f5c37e7` |
| `logs/serial.log` | 69 | `d459274eb3cdc4b63877e5936f4fb8d99b6a5b808f100c6ba7479ac3ff76e647` |
| `logs/archive/2026-12-17.log` | 30 | `2dc4e08311b9c40cc9a2131089bef92a7c2153a56881bd455eaa5d845228553a` |

- 记录迁移前的真实目录快照（`real-mig-before.json`）：`~/.dsh/storages/io-workbench` 1,242 个文件；`%LOCALAPPDATA%\skylight` 0 项；`%APPDATA%\Skylight` 20 项；DSH PID 集合。

### 4.2 第一次启动（真实 `app/main.mjs`）

启动命令（隔离环境；`--shell=never`）：

```text
node C:\Users\Administrator\orca\workspaces\dsh-io-workbench\swordtail\app\main.mjs --shell=never
```

结果：

- 宿主 PID 38024，发现文件 `T\mig\sky\skylight\host-38024-zgakzqtr.json`，stdout/stderr 均为空（无迁移告警）。
- 迁移后新根：

```text
T\mig\sky\ssh\ssh-profiles.json
T\mig\sky\ssh\host-keys.json
T\mig\sky\ssh\notes.txt
T\mig\sky\logs\serial.log
T\mig\sky\logs\archive\2026-12-17.log
```

- **内容一致**：迁移后逐文件 sha256 与迁移前完全相同（`SHA256_IDENTICAL=yes`）；文件 mtime 也原样保留（如 `ssh-profiles.json` 仍为 `2026-12-17T09:15:25.1306365Z`），证明是同盘 `rename` 语义。
- **标记**：`T\mig\sky\storage-root-migration.json` 存在，内容：

```json
{"version":1,"doneAt":1797499359532,"ssh":"renamed","logs":"renamed"}
```

形状校验：`version=1`、`doneAt` 为有限数字、`ssh`/`logs` 为非空字符串、键集合为 `doneAt/logs/ssh/version`；`doneAt` 对应 2026-12-17T09:22:39.532Z（17:22:39 +08:00）。

- **旧源清空**：`T\mig\home\.dsh\storages\io-workbench` 下 `ssh/` 与 `logs/` 已不存在，`find ... -mindepth 1 | wc -l` = **0**；父目录 `.dsh/storages/io-workbench` 本身仍保留为空目录（按实现语义：逐目录改名，不删除旧根父目录）。

关闭宿主：

```text
{"status":200,"body":{"ok":true,"value":{"accepted":true,"total":0}}}
HOST_ALIVE=False；发现目录剩余条目=0
```

### 4.3 第二次启动（幂等）

保持同一隔离环境再次启动 `app/main.mjs --shell=never`：

- 宿主 PID 33340，正常启动并写出发现文件；stdout/stderr 均为空（**无重复迁移、无告警**）。
- 标记文件 sha256 `f3c29b20ea5cb13e2cfa156b64765dbfb4c1c545bbe8b38f88f1df699854ad7a` 与 mtime `2026-12-17T09:22:39.5332343Z` 均未变，`doneAt` 仍为 `1797499359532`。
- 新根 5 个文件的清单（相对路径/大小/mtime）与第二次启动前逐行一致；旧源仍为 0 个条目。
- 关闭宿主同样返回 `accepted:true,total:0`，宿主退出、发现目录清空。

### 4.4 真实目录前后核对

| 目录 | 冒烟前 | 冒烟后 | 结论 |
|---|---|---|---|
| `~/.dsh/storages/io-workbench` | 1,242 文件，清单 digest `0a75e8a3c66c372b848f7a38dc5ad8d6fa6056c332bdc17a5c3dbc27d5acb2d0` | 1,242 文件，同一 digest | **未触碰**（这是迁移唯一会动的真实路径） |
| `%LOCALAPPDATA%\skylight` | 0 项，mtime `2026-12-17T01:44:54.5152000Z`，digest `e3b0c442...b855` | 完全相同 | **未触碰** |
| `%APPDATA%\Skylight` | 20 项，mtime `2026-12-17T01:44:54.4730599Z`，digest `17502ddf...a843ff` | 完全相同 | **未触碰** |
| `~/.dsh` 顶层 | 22 项（17:22:25 快照） | 23 项（17:27:21 快照） | 差异仅为 DSH 自身的 `settings.yaml` 周期性轮转（见下） |

`~/.dsh` 顶层的差异逐项核对：

- `settings.yaml`：冒烟前快照（17:22:25）时正好处于轮转间隙（不存在；当时 `.dsh` 目录 mtime 为 `09:22:02.2913897Z`），冒烟后出现，mtime `2026-12-17T09:25:00.0848243Z`；
- `settings.yaml.imported`：mtime 由 `09:22:00.0905701Z` 变为 `09:23:00.1274622Z`；
- 两次变化都发生在整分钟 `:00`，是 DSH（6 个 PID 全程未变）自己的每分钟配置轮转，与本轮隔离进程无关；真实 `~/.dsh` 内**没有**出现 `storage-root-migration.json` / `skylight` 等新条目，DSH PID 集合在冒烟前后完全一致。
- 隔离预检（第 1 节）已证明宿主解析到的 `home`/`legacyRoot` 均为临时目录，且唯一可能被迁移改动的 `~/.dsh/storages/io-workbench` 清单 digest 完全一致。

### 4.5 迁移结论

**通过**：同盘 `rename` 迁移内容/大小/mtime 与源一致；标记版本/形状正确；旧源子目录已迁空；第二次启动静默且不重复迁移；真实数据目录未被本轮隔离进程触碰（DSH 自身的分钟级轮转已单列说明）。

## 5. 未验证项与原因

1. **真实串口 `open → write → read → close` 未执行**：本机当前无在线串口设备（PnP present=0、`Win32_SerialPort`=0、pyserial=0、SERIALCOMM 无值）；COM20 仅为 `Status=Unknown` 的历史记录。实际 `open COM20` 返回干净的 `port/not-found`，未伪造读写。
2. **CLI `list` / `ssh-close` 命令名不存在**：当前 `serial-cli.mjs` 的 `KNOWN_ACTIONS` 无 `list`/`ssh-close`，分别以 PnP/pyserial 枚举与 `close --session` 替代；已记录退出码 64 与 usage。
3. **frpc 二进制路径**：任务卡中的 `C:\Users\Public\frpc.exe` 本机不存在；使用 `C:\ProgramData\OmniHost\frp\frpc.exe`（v0.69.0）加载同一份 `C:\Users\Public\dsh-frpc.ini`，只启动/停止自己的 PID 4812，未使用 `停止访问.bat`。
4. **SSH 宿主启动方式**：SSH 项用 `app/main.mjs --shell=never` 直接启动宿主；CLI 自动拉起独立主机已在串口项验证（`app/main.mjs --shell=auto`，非 DSH）。
5. **串口设备相关边界**：`waiting-device`/拔插重连/真实 `write`/`flash` 未验证（无设备）；串口设备上线后可复用本记录 2.2 的命令补测。
6. **迁移分支覆盖**：本轮只跑同盘 happy path（`renamed`）与幂等；跨盘 EXDEV、ACL/占用、conflict 等分支仍由单测覆盖，未在真实磁盘构造。
7. **真实 `~/.dsh` 的 DSH 运行态写入**：冒烟时间窗内 DSH 自身有 `settings.yaml` 轮转，已逐项列明；与本轮隔离进程无关。

## 6. 交付摘要

- 分支：`real-env-verify`（`main` = `65cd465`，`merge-base` = `65cd465`）
- 相对 `main` 的改动：仅新增本文件 `deliverables/U-真实环境验证-自测记录.md`；未改代码/测试。
- 三项结果：
  - 真实串口：**跳过**（无在线设备；已记录 PnP/系统枚举证据与 `open COM20` 的 `port/not-found`）；
  - 真实 SSH：**通过**（隧道 → Darwin 24.6.0 arm64，`ssh-open/ssh-exec/close` 全 0 退出，`SKYLIGHT-OK`）；
  - 存储迁移冒烟：**通过**（sha256/mtime 一致、标记 `version=1, ssh/logs=renamed`、旧源清空、二次启动静默幂等、真实目录未变）。
- 清理与边界：只停止自己启动的 frpc PID 4812 与隔离宿主；DSH 6 个 PID、既有 3 个 frpc PID 未变；未 push/PR、未打安装包、未改版本号、未动真实数据目录。
- 证据文件保留在 `T\work\`（`iso-probe.mjs`、`host-shutdown.mjs`、`snapshot-real.ps1`、`serial-*.out`、`ssh-*.out`、`mig-*.sha256/manifest`、`real-*.json`），均为临时目录，不在仓库内。
