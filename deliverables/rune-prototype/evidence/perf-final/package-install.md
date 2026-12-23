# 明窗性能优化正式包：重建、覆盖安装与运行验证（item 156，done-means ⑤）

- 日期：2026-12-22（Windows 本地时间 2026-12-23 02:26–02:29 +08:00）
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`，分支 `rune-recon`
- 开工基线 HEAD：`8513788582caa620f58f63438ba27e0ea78f54ab`（`git status` 干净）
- 本单只做打包/安装/验证，未修改产品代码、测试、脚本或配置。

## 一、正式包重建（b7-build-release.ps1）

命令：

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b7-build-release.ps1
```

使用默认参数：`-OutRoot 'D:\rune-b7-release'`、`-TargetDir 'D:\rune-target'`、`-NodeRuntime 'D:\rune-b1-release\明窗 发布验证\runtime'`。构建前确认该 runtime 目录下 `node.exe`（91,694,408 字节）与 `LICENSE`（159,872 字节）存在。npm ci 正常联网完成（`added 37 packages in 19s`）；cargo release 编译成功（56.13s，仅有既有 dead-code 警告），脚本整体 `seconds=97.664`，退出码 0，无卡点。

### b7-build.json（`D:\rune-b7-release\b7-build.json`）

| 字段 | 值 |
| --- | --- |
| `ok` | `true` |
| `sourceHead` | `8513788582caa620f58f63438ba27e0ea78f54ab` |
| `sourceDirty` | `false` |
| `exeSha256` | `cb24824d63e559f46e062e9d26ab13a77c098c37f41c8eaf07a9ab8825111181` |
| `fileCount` | `1048` |
| `totalBytes` | `182857039` |
| `productionModules` | `19` |
| `nodeVersion` | `v24.15.0` |
| `nodeExeSha256` | `3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5` |
| `packageRoot` | `D:\rune-b7-release\明窗 0.4.0 正式包` |

### payload 内 `VERSION`

```
product=Skylight
version=0.4.0
sourceHead=8513788582caa620f58f63438ba27e0ea78f54ab
sourceDirty=False
builtAt=2026-12-23T02:26:56.5660937+08:00
nodeVersion=v24.15.0
nodeExeSha256=3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5
nodeLicenseSha256=8efdacdc1cfa3460aeb7fe98e3c54337b971d5da70e6eee292b73b981acb220c
```

`VERSION` SHA-256 = `b8543200af297e7e6280e5da5fd7df617a68506c716d2ddf5e11e91402183d22`（与安装目录一致）。

### package-manifest.json

- `sourceHead=8513788582caa620f58f63438ba27e0ea78f54ab`，`sourceDirty=false`
- `version=0.4.0`，`nodeVersion=v24.15.0`，`exeName=明窗.exe`
- `fileCount=1048`（`files` 条目数 1048），`totalBytes=182857039`
- 实际计数：包目录（含 payload 1044 个文件 + 4 个包级脚本/README + `package-manifest.json`，manifest 自身不计入条目）= 1049 个文件，与 `fileCount=1048` 一致。
- 目录内无 `_node-prod` staging 残留。

### exe 校验（`payload\明窗.exe`）

- SHA-256 = `cb24824d63e559f46e062e9d26ab13a77c098c37f41c8eaf07a9ab8825111181`，与 `b7-build.json` 的 `exeSha256` 一致。
- PE 头核对（Python 解析 PE）：`e_lfanew=0x78`，PE 签名 `PE\0\0`，Machine `0x8664`（x64），Optional Header Magic `0x20b`（PE32+）；`e_lfanew + 0x18 + 0x44` 处 2 字节 `Subsystem = 2`（Windows GUI，非控制台）。
- 内嵌图标核对：解析 `.rsrc` 段，`RT_GROUP_ICON`（id 1，语言 1033）含 7 帧，`RT_ICON` ids 1–7；逐帧与仓库 `build\icon.ico` 的 7 帧字节完全一致（尺寸 16/24/32/48/64/128/256，帧字节数 719/1155/1624/2437/3311/7000/14280，`ALL_MATCH=True`）。`build\icon.ico` 与 `payload\icon\icon.ico` SHA-256 均为 `e46ac652e93a88c25245727f95860c9f297913d0576568d6980c3729630085e4`。

### payload 代码与仓库 HEAD 一致性

- `diff -r payload\host 仓库 host`、`diff -r payload\app 仓库 app`、`diff -r payload\mcp 仓库 mcp` 均为空；`scripts\serial-cli.mjs` 与仓库同名文件逐字节一致。
- `payload\host` 中不含 `read-backpressure.js`；含 `stream.js`、`serial-session.js`、`log-archive.js`、`raw-log.js` 等。
- git blob 哈希抽查（仓库 / payload 一致）：
  - `host/stream.js` = `abe854e00fbdb261710d2d83a19a58e365066af3`
  - `host/serial-session.js` = `18c2e146205c66445605d7aaf2c5b9e55a16914a`
  - `host/log-archive.js` = `c055a971b01159ba49ca98030964f0ef057cdc01`
  - `host/raw-log.js` = `1138c9befcd861a55a0b4ea16a11e4cc98b92b4b`
  - `app/main.mjs` = `77cad080e4864e2c0c548583de26e5e8dee80c1f`
  - `mcp/proxy.mjs` = `2eeaab7da6e864e41ca6d2f770f42c063e0f3f06`
  - `scripts/serial-cli.mjs` = `9f1b2d21006377248b8cc8641fa48d6f92a08387`
- payload 顶层仅有 `app host icon mcp node_modules package.json runtime scripts VERSION 明窗.exe`，不含 `deliverables/`、`test/`、`docs/`、`.git` 等开发文件。
- `payload\node_modules` 顶层 19 个模块：`asn1 bcrypt-pbkdf buildcheck cpu-features debug koffi @koromix ms nan node-addon-api node-gyp-build safer-buffer @serialport serialport ssh2 tweetnacl ws @xterm`；无 `electron` / `electron-builder`。

## 二、覆盖安装到桌面

命令：

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'D:\rune-b7-release\明窗 0.4.0 正式包\install.ps1' -Target 'C:\Users\Administrator\AppData\Local\Programs\Skylight' -Force
```

安装输出（退出码 0）：

```json
{
    "ok":  true,
    "target":  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight",
    "version":  "0.4.0",
    "backup":  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight.rune-backup-20261223-022749",
    "shortcuts":  [
                      "C:\\Users\\Administrator\\Desktop\\明窗.lnk",
                      "C:\\Users\\Administrator\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\明窗.lnk"
                  ],
    "files":  1044,
    "manifest":  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Skylight\\install-manifest.json"
}
```

（安装时 DSH MCP proxy 进程在运行但未导致 Move-Item/Copy-Item 失败，未触碰该进程。）

### 备份与安装结果

- 新备份目录存在：`C:\Users\Administrator\AppData\Local\Programs\Skylight.rune-backup-20261223-022749`；其中旧 `VERSION`：`sourceHead=605c5f358c05c08406b590b9e1d6334e66d8bfe8`、`sourceDirty=False`、`builtAt=2026-12-22T16:47:03.8641982+08:00`；旧 `明窗.exe` SHA-256 = `4c4b2a28d657f64f5ebe96629ad7f3ca85387988fbf5004c3b0662672d261975`（与安装前 `b7-build.json` 一致）。
- 安装目录 `install-manifest.json`：`installedAt=2026-12-23T02:27:51.5848734+08:00`，`sourcePackage=D:\rune-b7-release\明窗 0.4.0 正式包`，`backup` 同上，`files=1044`。实际安装目录含 1045 个文件（1044 个 payload 文件 + 安装后写入的 `install-manifest.json`），与 manifest 相符。
- 安装目录 `VERSION`：`sourceHead=8513788582caa620f58f63438ba27e0ea78f54ab`、`sourceDirty=False`、`nodeVersion=v24.15.0`（SHA-256 `b8543200...`，与包内 `VERSION` 逐字节一致）。
- 安装目录 `明窗.exe` SHA-256 = `cb24824d63e559f46e062e9d26ab13a77c098c37f41c8eaf07a9ab8825111181`，与 b7-build `exeSha256` 一致；`runtime\node.exe` SHA-256 = `3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5` 一致。
- 抽查文件与仓库 HEAD / payload 逐字节一致：`明窗.exe`、`VERSION`、`runtime/node.exe`、`host/stream.js`、`app/main.mjs`、`mcp/proxy.mjs`；`host/stream.js`、`host/serial-session.js`、`host/log-archive.js`、`host/raw-log.js` 的 git blob 哈希与仓库 HEAD 相同；`host/read-backpressure.js` 不存在。
- 快捷方式（WScript.Shell 解析）：
  - 桌面 `C:\Users\Administrator\Desktop\明窗.lnk` → TargetPath `C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe`，WorkingDirectory `C:\Users\Administrator\AppData\Local\Programs\Skylight`，IconLocation `C:\Users\Administrator\AppData\Local\Programs\Skylight\icon\icon.ico,0`。
  - 开始菜单 `C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\明窗.lnk` 同上。

## 三、安装版运行验证

启动前状态：仅有既有 DSH 桌面端 MCP proxy 进程（PID 33600，命令行 `runtime\node.exe ...\mcp\proxy.mjs --agent-name dsh-desktop`），未触碰；无 `明窗.exe`、无 Host（`app\main.mjs`）、无 electron。`%LOCALAPPDATA%\skylight` 下仅有 3 个旧的遗留 discovery 文件（host-30768 / host-12980 / host-35044）。

### 启动（桌面快捷方式）

- 时间：`2026-12-23T02:28:40.1544357+08:00`。
- 方式：`Start-Process -FilePath 'C:\Users\Administrator\Desktop\明窗.lnk'`（快捷方式自带工作目录 = 安装目录；未传特殊环境变量，使用真实用户 `%LOCALAPPDATA%\skylight`）。
- 约 2.5s 后（`waited_ms=2523`）进程：
  - `pid=37716` `明窗.exe`：路径 `C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe`，ppid 31640。
  - `pid=35008` `node.exe`：父进程 37716，路径 `C:\Users\Administrator\AppData\Local\Programs\Skylight\runtime\node.exe`，命令行 `"C:\Users\Administrator\AppData\Local\Programs\Skylight\runtime\node.exe" C:\Users\Administrator\AppData\Local\Programs\Skylight\app\main.mjs --shell=never`。
  - 仍存在的既有 DSH MCP proxy：`pid=33600` `node.exe ...\mcp\proxy.mjs --agent-name dsh-desktop`（未触碰）。
  - `electron_or_shell_main_count=0`：无 electron、无 `shell\main.mjs` 进程。

### 发现文件、health 与 RPC

- 新发现文件：`%LOCALAPPDATA%\skylight\host-35008-tleoa0ql.json`，mtime `2026-12-23T02:28:44.5331204+08:00`（不早于启动时刻），内容：`pid=35008`、`url=http://127.0.0.1:53850`、`protocol=2`、`token=TLeOA0qlY5JXV1Qr53rlBKzTqBTmzhVY2PDeUL2KJDQ`。`host.lock.json` 指向同一 pid/发现文件。Host 监听 `127.0.0.1:53850`（PID 35008）。
- `GET http://127.0.0.1:53850/health`（无 token）：HTTP `200`，body：
  `{"ok":true,"pid":35008,"state":"running","startedAt":1797964124368,"protocol":2,"version":"0.4.0"}`（版本 0.4.0 正确）。
- `POST /rpc`（header `x-skylight-token`，body `{"action":"host.status","params":{},"client":{"kind":"cli"}}`）：HTTP `200`，body：
  `{"ok":true,"value":{"host":{"state":"running","pid":35008,"startedAt":1797964124368,"protocol":2,"version":"0.4.0","shell":{"attached":true,"pid":35008,"windowOpen":true},"occupancy":{"exclusive":false,"reasons":["仍有 1 个其他客户端连接（cli）"],"tasks":[],"clients":[{"kind":"cli","known":false,"activeOps":1}]}},"sessions":[]}}`
  - 关键字段：`ok=true`，`host.state=running`，`host.version=0.4.0`，`host.shell.attached=true`，`host.shell.windowOpen=true`（窗口已附着）。`occupancy.exclusive=false` 是因为本次 cli 连接占用了 1 个客户端计数。
- 可选 `projects.list`（`client.kind=cli`）：HTTP `401 未经授权`（壳专用动作，按任务要求跳过，不追究）。

### 关闭窗口与进程退出

- 时间 `2026-12-23T02:29:01.8971124+08:00`，对 PID 37716 调用 `CloseMainWindow()`（窗口句柄 1836120，标题 `Skylight`），返回 `True`。
- `明窗.exe`（PID 37716）：`rune_exited=True`，80ms 后退出（`2026-12-23T02:29:01.9856530+08:00`）。
- Host `runtime\node.exe app\main.mjs --shell=never`（PID 35008）：`host_exited=True`，关窗后 1442ms 退出（`2026-12-23T02:29:03.3387173+08:00`），按独占空闲正常退出。
- 清理结果：发现文件 `host-35008-tleoa0ql.json` 与 `host.lock.json` 已删除；旧的 3 个遗留 discovery 文件保持原样。
- 关闭后剩余相关进程：仅既有 DSH MCP proxy（`pid=33600`）。本次启动的 `明窗.exe` 与 Host 均已退出，无残留；未强杀任何进程。

## 四、未验证项与异常

- 未验证 `projects.list` 的实际返回（cli 身份 401，属壳专用动作，按任务说明跳过）。
- 未接真机/真实串口/SSH，未截图（按任务限制）。
- 安装时 DSH MCP proxy 正在运行，但目录移动与复制均成功，无安装异常；构建期间 cargo 仅输出既有 dead-code 警告，npm ci 正常联网，无卡点。
- 启动后约 2.5s 内 discovery 文件尚未出现（Host 约 4.4s 时就绪写入）；本次验证以启动后 20s 内出现的 `host-35008-tleoa0ql.json` 为准，属正常启动时序，非缺陷。
