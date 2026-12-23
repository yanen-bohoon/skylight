# U-Skylight 安装包四次重打与替换 · 自测记录

- 日期：2026-12-17
- 分支：`skylight-release-4`（从 `main` `ffcb238` 切出）
- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\skylight-release-4`
- 基点核对：
  - `git rev-parse HEAD` = `ffcb2383502d7d4c209fe6bd2f58e2ae633ff02d`
  - `git rev-parse main` = `ffcb2383502d7d4c209fe6bd2f58e2ae633ff02d`
  - `git merge-base main HEAD` = `ffcb2383502d7d4c209fe6bd2f58e2ae633ff02d`
  - 基点即批次清理 A/B/C（数据与迁移非阻塞项、旧 RPC 清理、MCP 工具描述压缩等）与调试场景 MVP 设计合入后的 main；版本仍为 `0.4.0`。
- 结论：**构建、asar 内关键文件零漂移、本机静默覆盖安装、安装版启动与 `/health`、关窗干净退出验收均通过**。最终一轮冒烟 `CloseMainWindow()` 后 **372 ms** 进程树自然退出、主进程退出码 **0**、无新窗口/错误对话框、无进程与发现文件残留、未强杀；真实 `%APPDATA%\Skylight` 顶层元数据在安装前后与冒烟前后**逐行完全一致**（零 Chromium 运行态变化），真实 `~/.dsh` 与 `%LOCALAPPDATA%\skylight` 在冒烟时间窗内逐行一致。

## 一、构建

### 1.1 命令与环境

- 构建命令（WSL 内用绝对路径 `/mnt/c/Windows/System32/cmd.exe` 调起 Windows 侧 npm）：
  - `cmd.exe /d /s /c "cd /d C:\Users\Administrator\orca\workspaces\dsh-io-workbench\skylight-release-4 && npm install"`
  - `cmd.exe /d /s /c "cd /d C:\Users\Administrator\orca\workspaces\dsh-io-workbench\skylight-release-4 && npm run dist:win"`
- 环境：Windows 10 企业版 LTSC 10.0.19044.7291（x64）/ Node v24.15.0 / npm 11.12.1 / electron-builder 26.18.1 / Electron 44.12.2。
- `npm install`：退出码 0，2026-12-17 16:53:40–16:54:06（+08:00，约 26 秒）；`added 357 packages, and audited 358 packages in 25s`；`postinstall` 的 `ensure-electron` 检测到 `dist/electron.exe` 缺失/版本不符，调用 `electron/install.js` 自愈后报告 `已就绪`。出现 5 条 deprecated 告警（`inflight@1.0.6`、`rimraf@2.6.3`、`glob@7.2.3`、`whatwg-encoding@3.1.1`、`boolean@3.2.0`）与 13 条 audit 告警（12 moderate / 1 high，不阻断构建）。
- `npm run dist:win`（`electron-builder --win nsis`）：退出码 0，16:54:17–16:55:50（+08:00，约 93 秒）。日志要点：
  - `electron-builder version=26.18.1 os=10.0.19044`
  - `author is missed in the package.json`（既有告警，未改配置）
  - 原生依赖重建：`@serialport/bindings-cpp`、`cpu-features` 完成
  - `packaging platform=win32 arch=x64 electron=44.12.2 appOutDir=dist\win-unpacked`
  - `downloaded electron zip extracted successfully`
  - `duplicate dependency references dependencies=["debug@4.4.0","debug@4.4.0","debug@4.4.0"]`（既有告警）
  - `updating asar integrity executable resource executablePath=dist\win-unpacked\Skylight.exe`
  - `no code signing certificate configured, signing is skipped`（未签名，符合约定）
  - `building target=nsis file=dist\Skylight-0.4.0-setup.exe archs=x64 oneClick=false perMachine=false`
  - `building block map blockMapFile=dist\Skylight-0.4.0-setup.exe.blockmap`

### 1.2 零漂移核对

- `node scripts/build-client.mjs` → `client.js generated regions already up to date`（退出码 0）。
- `git status --short` 无输出；`git diff --exit-code client.js` 退出码 0；`git diff --exit-code package-lock.json` 退出码 0。
- 工作区 `client.js`：1,314,232 字节，sha256 `27d30a2f06f4dbd164df29cfa844f5f341484adcf5408f9f75a2d295559b4b12`。
- 从 `dist/win-unpacked/resources/app.asar` 用 `@electron/asar` 提取并计算 sha256，与工作区文件及 `git show ffcb238:<path>` 逐字节比对：

| asar 内文件 | 大小（字节） | sha256 | 与工作区/`ffcb238` 源码一致 |
|---|---:|---|---|
| `shell/main.mjs` | 43,186 | `7d6f4df689f39030831fb6658558868fd8d487f65d556ef91b525f9017132f5f` | 是 |
| `shell/userdata-migration.mjs` | 15,727 | `2061b8dafd077c7f0452e43a9724675ac77afdb64b92c435465d0f90ab816b7e` | 是 |
| `app/migrate.mjs` | 42,512 | `3de39639f2a6666752824a822c9643dbc3aaef9ac899bb790aa42daf54dde350` | 是 |
| `client.js` | 1,314,232 | `27d30a2f06f4dbd164df29cfa844f5f341484adcf5408f9f75a2d295559b4b12` | 是 |

- 打包 `package.json`（asar 内）：`name=@local/skylight`、`version=0.4.0`、`productName=Skylight`、`main=shell/main.mjs`，与源码一致。
- asar 清单共 940 条目；仓库 `test/` 未打包（无 `/test/` 顶层条目），仅存在上游依赖 `node_modules/cpu-features/deps/cpu_features/test/` 下 3 个文件（`CMakeLists.txt`、`filesystem_for_testing.h`、`hwcaps_for_testing.h`），与既有打包口径一致。

### 1.3 产物大小与 sha256

| 产物 | 大小（字节） | sha256 |
|---|---:|---|
| `dist/Skylight-0.4.0-setup.exe` | 125,461,986 | `e90828b05e89bd5f1c0181e011b4a7ea5e1094cf27abc8be5edeb7b5edcfcd67` |
| `dist/win-unpacked/Skylight.exe` | 247,711,232 | `1ee8d49a7c50f1da4eda68134f89dad5666cd9c3065eaa662009b736e689a6e7` |
| `dist/win-unpacked/resources/app.asar` | 13,518,971 | `5590c62f1c6325ecd05eb1e0de0548800d44a93b4b8860524ffe102effed63da` |
| `dist/Skylight-0.4.0-setup.exe.blockmap` | 133,226 | `88617c0a3407390407cb56a7489d7cb01273e82015957b1326a9ffdf9fdb16f2` |

- 构建产物 `dist/win-unpacked/Skylight.exe` 的 `VersionInfo`：
  - `FileDescription : Skylight`
  - `ProductName : Skylight`
  - `FileVersion : 0.4.0`
  - `ProductVersion : 0.4.0.0`
  - `InternalName : Skylight`
  - `CompanyName : GitHub, Inc.`
  - `LegalCopyright : Copyright © 2026 Skylight`

## 二、本机安装替换

### 2.1 安装前状态

- 安装前确认无 Skylight / dsh-pane 进程（`Skylight: 0`、`dsh-pane: 0`）；本机已装上一轮（三次重打）包于 `%LOCALAPPDATA%\Programs\Skylight`。
- 安装前记录（16:56:40 +08:00）：
  - `%LOCALAPPDATA%\Programs\Skylight\Skylight.exe`：247,711,232 字节 / `4d3ef8f51f40727702b0b31af1dac55d520301466b5f140773729ce519e465a5`（mtime 2026-12-17T09:41:32+08:00，与三次重打记录一致）
  - `%LOCALAPPDATA%\Programs\Skylight\resources\app.asar`：13,588,763 字节 / `425007493e45d4ea4fa2c48536f29e01ae50f0ba990ef2becd0c7d85ea927619`
- 真实 `%APPDATA%\Skylight`：20 个顶层条目，目录 mtime 2026-12-17T09:44:54.4730599+08:00；`%APPDATA%\dsh-pane` 不存在。

### 2.2 覆盖安装

- 命令：`Start-Process 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\skylight-release-4\dist\Skylight-0.4.0-setup.exe' -ArgumentList '/S' -Wait -PassThru`
- 结果：`ExitCode=0`，耗时 `24,146 ms`（16:56:50.185 → 16:57:14.330 +08:00）。

### 2.3 安装前后对比

| 项目 | 安装前 | 安装后 | 结论 |
|---|---|---|---|
| `Skylight.exe` 大小 / sha256 | 247,711,232 / `4d3ef8f51f40727702b0b31af1dac55d520301466b5f140773729ce519e465a5` | 247,711,232 / `1ee8d49a7c50f1da4eda68134f89dad5666cd9c3065eaa662009b736e689a6e7` | 与 `dist/win-unpacked/Skylight.exe` 一致 |
| `resources/app.asar` 大小 / sha256 | 13,588,763 / `425007493e45d4ea4fa2c48536f29e01ae50f0ba990ef2becd0c7d85ea927619` | 13,518,971 / `5590c62f1c6325ecd05eb1e0de0548800d44a93b4b8860524ffe102effed63da` | 与 `dist/win-unpacked/resources/app.asar` 一致 |

- 已安装 `app.asar` 校验（`@electron/asar` 直接读安装目录）：
  - 清单 940 条目，含 `/shell/userdata-migration.mjs`；
  - 提取哈希：`shell/main.mjs` = `7d6f4df689f39030831fb6658558868fd8d487f65d556ef91b525f9017132f5f`（= 源码）、`shell/userdata-migration.mjs` = `2061b8dafd077c7f0452e43a9724675ac77afdb64b92c435465d0f90ab816b7e`（= 源码）、`app/migrate.mjs` = `3de39639f2a6666752824a822c9643dbc3aaef9ac899bb790aa42daf54dde350`（= 源码）、`client.js` = `27d30a2f06f4dbd164df29cfa844f5f341484adcf5408f9f75a2d295559b4b12`（= 工作区）；`package.json` 为 `@local/skylight` 0.4.0 / `Skylight`。
  - 已安装 exe `VersionInfo`：`FileDescription=Skylight`、`ProductName=Skylight`、`FileVersion=0.4.0`、`ProductVersion=0.4.0.0`、`InternalName=Skylight`、`CompanyName=GitHub, Inc.`、`LegalCopyright=Copyright © 2026 Skylight`。
  - 冒烟结束后再次核对安装目录 exe / asar sha256 未变。
- 快捷方式（WScript.Shell 读取）：
  - 桌面 `C:\Users\Administrator\Desktop\Skylight.lnk`：`TargetPath=...\Programs\Skylight\Skylight.exe`、`WorkingDirectory=...\Programs\Skylight`、`IconLocation=...\Skylight.exe,0`；文件未重写（LastWrite 仍为 2026-12-17T07:05:39.319+08:00）。
  - 开始菜单 `...\Start Menu\Programs\Skylight.lnk`：同上目标/工作目录/图标；安装器重建（LastWrite 2026-12-17T16:57:13.739+08:00）。
  - 桌面与开始菜单的 `dsh-pane.lnk` 均不存在。
- 注册表卸载项（HKCU / HKLM / WOW6432Node `...\CurrentVersion\Uninstall\*` 按 `Skylight|dsh-pane|dsh-serial|io-workbench` 过滤）：
  - 仅 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\44e2f3b8-26e9-5190-8ef7-f4d54d85aff0`：`DisplayName=Skylight 0.4.0`、`DisplayVersion=0.4.0`、`InstallLocation=`（空）、`UninstallString="C:\Users\Administrator\AppData\Local\Programs\Skylight\Uninstall Skylight.exe" /currentuser`。
  - 安装前后该项完全一致；无旧 `dsh-pane` 条目。
- 旧残留目录（只记录，未删除；安装与冒烟前后条目数/mtime 均未变）：
  - `%LOCALAPPDATA%\io-workbench` 存在（顶层 15 项，mtime 2026-12-16T16:46:30+08:00）
  - `%LOCALAPPDATA%\dsh-serial-log` 存在（顶层 12 项，mtime 2026-12-17T07:00:25+08:00）
  - `%LOCALAPPDATA%\dsh-pane` 存在（顶层 13 项，mtime 2026-12-16T16:52:00+08:00）
  - `%LOCALAPPDATA%\@localdsh-serial-log-updater` 存在（顶层 1 项，mtime 2026-12-16T13:57:44+08:00）
  - `%LOCALAPPDATA%\skylight-cli` 不存在；`%LOCALAPPDATA%\Programs\dsh-pane` 不存在
- 真实 `%APPDATA%\Skylight` 未被安装器改动：
  - 安装前（16:56:40）与安装后（16:57:1x）分别记录顶层条目元数据（名称、类型、文件大小、mtime，未读取文件内容）并逐行比对：**完全一致**（20 个条目；目录 mtime 保持 2026-12-17T09:44:54.4730599+08:00）。
  - `%APPDATA%\dsh-pane` 安装前后均为不存在。

## 三、安装版冒烟

### 3.1 隔离方式与说明

本版 `app/main.mjs` 在主机启动时会把旧存储根 `~/.dsh/storages/io-workbench/{ssh,logs}` 一次性迁到 Skylight 存储根（Windows 默认 `%LOCALAPPDATA%\skylight`）。本机旧存储根真实存在（1,242 个文件、约 1.6 MB），若按真实 profile 启动会触发迁移、移动真实数据；任务卡要求“不碰真实 `~/.dsh`、`%LOCALAPPDATA%\skylight` 数据”，因此冒烟使用临时目录做完整隔离：

- `--user-data-dir=C:\Users\Administrator\AppData\Local\Temp\skylight-release-4\smoke\electron-userdata`：隔离 Chromium profile；
- `SKYLIGHT_HOME=...\smoke\home`：隔离主机存储根与发现目录（发现目录为 `...\smoke\home\skylight`）；
- `HOME` / `USERPROFILE=...\smoke\userprofile`（并创建其下 `AppData\Roaming`、`AppData\Local`）：让 Node `os.homedir()` 指向临时目录，使旧 `~/.dsh` 与旧 launcher 偏好不在检查范围内；
- 真实 `%APPDATA%` / `%LOCALAPPDATA%` 环境变量保持原值。经探针实测，Electron 44 的 `app.getPath('appData')` 跟随 `USERPROFILE` 派生（临时 `AppData\Roaming` 存在时返回临时路径），因此 userData 迁移也只检查临时目录。

这比三次重打时的口径更严格：真实 `%APPDATA%\Skylight` 连 Chromium 运行态写入都没有，真实 `~/.dsh`/`%LOCALAPPDATA%\skylight` 零改动。

冒烟执行说明：共跑多轮。早期一轮因临时 profile 未创建 `AppData\Roaming`，出现一次 `userData 迁移失败（Failed to get 'appData' path），继续启动` 告警（隔离参数问题，非安装包问题；应用仍正常启动与退出），补齐目录后告警消失。另有一次冒烟脚本自身的事件处理挂起（脚本工具问题，非应用问题），已用 `CloseMainWindow()` 干净关闭清理并以最终脚本重跑。下列数据取最终两轮（17:06:17 与 17:07:00 启动）。

### 3.2 启动与发现

- 启动：安装版 `%LOCALAPPDATA%\Programs\Skylight\Skylight.exe`（17:06:17.469 +08:00 启动，主进程 PID 15840）。
- 窗口与发现：启动后 **1,028 ms** 等到主窗口与发现文件；主窗口 PID 15840、`MainWindowHandle=22,355,236`、`MainWindowTitle=Skylight`。
- 进程树（`Win32_Process`，共 5 个 `Skylight` 进程，路径均为安装目录 `...\AppData\Local\Programs\Skylight\Skylight.exe`）：
  - `15840`（主进程，`--user-data-dir=...\smoke\electron-userdata`）
  - `17520`（`--type=renderer`）
  - `52204`（主机：`...\resources\app.asar\app\main.mjs --shell=never`）
  - `68716`（`--type=utility --utility-sub-type=network.mojom.NetworkService`）
  - `69060`（`--type=gpu-process`）
- 发现文件：`...\smoke\home\skylight\host-52204-n5vcikpd.json`（258 字节）；关键字段：`url=http://127.0.0.1:58236`、`pid=52204`、`protocol=2`、`lock=...\smoke\home\skylight\host.lock.json`、`startedAt=1797498378198`（一次性 token 字段略）。
- `/health`：`Invoke-WebRequest http://127.0.0.1:58236/health` 返回 **HTTP 200**，正文：
  `{"ok":true,"pid":52204,"state":"running","startedAt":1797498378181,"protocol":2,"version":"0.4.0"}`

### 3.3 关窗验收（本卡核心）

- 关窗前可见窗口：`hwnd=22,355,236|pid=15840|class=Chrome_WidgetWin_1|visible=True|title=Skylight`（子窗口 `Chrome_RenderWidgetHostHWND:Chrome Legacy Window`）。
- 关闭操作：17:06:19.585 +08:00 对主窗口（PID 15840，`MainWindowHandle=22,355,236`，标题 `Skylight`）调用 `CloseMainWindow()`（等价于点窗口 ×）：
  - 返回值：**`True`**。
- 关闭时间线（以调用 `CloseMainWindow()` 前起算，100 ms 轮询，上限 15 秒）：

| 相对时间 | 事件 |
|---|---|
| t=31 ms | `Skylight` 进程 4 个（15840, 17520, 68716, 69060；主机 52204 已退出） |
| t=190 ms | 进程 2 个（15840, 69060；renderer 17520、network 68716 已退出） |
| t=345 ms | `Skylight` 进程数 = 0 |
| t=372 ms | 判定进程树自然退出（未触发 15 秒超时） |

- 关窗结果：
  - **退出耗时：372 ms**（进程树全部退出，轮询粒度 100 ms）；
  - **是否干净退出：是**；`EXITED_NATURALLY=True`，主进程 `HasExited=True`，**主进程退出码 = 0**；
  - **是否有错误框：无**。关窗后每 100 ms 枚举所有 Skylight 进程的可见顶层窗口及子窗口文本，未出现任何新窗口/错误对话框，未出现 `Object has been destroyed`；关闭前仅有主窗口 `Skylight`；
  - **是否强杀：否**（全程未执行 `Stop-Process -Force` / `taskkill /F`）。
- 关窗后复查：
  - `Skylight` 进程数 = 0；`dsh-pane` 进程数 = 0；
  - 临时发现目录 `...\smoke\home\skylight` 内条目数 = 0（`host-*.json` 与 `host.lock.json` 随退出清除）；
  - 临时 Chromium profile `...\smoke\electron-userdata` 留有 `Preferences`、`Local Storage`、`Network`、`Session Storage` 等运行态文件（证明确实使用了 `--user-data-dir` 临时目录）；临时 profile 下无 `.dsh` 目录；
  - 冒烟后安装目录 exe / asar sha256 与构建产物一致，未变化。
- 复跑一轮（17:07:00.405 前记录基线 → 17:07:01.788 启动 → 17:07:04.284 结束）：`CloseMainWindow()` 返回 `True`，**427 ms** 进程树自然退出、退出码 **0**、无新窗口、发现目录清空，结果与上轮一致。

### 3.4 真实数据与进程核对

- 真实 `%APPDATA%\Skylight` 顶层元数据（名称/类型/大小/mtime，未读取内容）：
  - 安装前、安装后、冒烟后、复跑后分别记录并逐行比对：**四次完全一致**（20 个顶层条目；清单 sha256 `20b845cd14e2a820759e9a159ac1a81a98aa371d34a1f8afc71531491fffb556`；目录 mtime 保持 2026-12-17T09:44:54.4730599+08:00）。
  - 即：本次冒烟**没有产生任何 Chromium 运行态变化**（比“只允许已知运行态变化”更严格）。
- 真实 `%LOCALAPPDATA%\skylight`：条目数 0，目录 mtime 保持 2026-12-17T09:44:54.5152000+08:00，未变化。
- 真实 `~/.dsh`：
  - `~/.dsh/storages/io-workbench`（1,242 个文件、约 1.6 MB）在最后一次冒烟的时间窗（17:07:00.405 前 → 17:07:04.284 后）内做逐文件清单（相对路径/类型/大小/mtime）比对：**除记录时间戳行外逐行一致**（内容 sha256 `0bc4e8eb35d59de3eacd0c8fac2d89d45af10f5d31486074880226272e8b41c5`）。`~/.dsh` 顶层条目同样一致。
  - 观察项：17:05:56–17:06:00 期间 `~/.dsh/storages/io-workbench/logs`、`~/.dsh/settings.yaml` 等 mtime 有更新，均发生在最终冒烟启动（17:06:17）之前，属 DSH（DeepSeek Harness）自身运行态写入；对应 DSH 6 个 PID 全程未变。
- 进程：
  - DSH（`DeepSeek Harness`）：冒烟前 6 个 → 冒烟后 6 个，PID 集合完全一致（31516, 51768, 63896, 67220, 67224, 67316）。
  - Orca：原有 7 个 PID（23548, 27912, 53952, 63144, 66060, 66728, 68500）冒烟前后完全一致；期间观察到 Orca 瞬时辅助进程 42736、68300 出现后退出（不在 Skylight 进程树内，非 Skylight 子进程），未重启/触碰 DSH 或 Orca。
- 旧目录（`io-workbench` / `dsh-serial-log` / `dsh-pane` / `@localdsh-serial-log-updater` / `wrasse` 工作区）全程只读记录，未删除、未改名。

## 四、未验证项与边界

1. **真实存储根迁移未执行**：按任务卡“不碰真实 `~/.dsh`、`%LOCALAPPDATA%\skylight`”的要求，冒烟通过临时 `SKYLIGHT_HOME` / `USERPROFILE` / `--user-data-dir` 隔离，未在本机触发真实首次迁移。已证明“安装包里的代码 = 通过测试的代码”：已安装 `app.asar` 内 `app/migrate.mjs`、`shell/main.mjs`、`shell/userdata-migration.mjs`、`client.js` 与 `ffcb238` 源码逐字节一致；迁移逻辑由仓库测试覆盖（main 全量基线 1742 总 / 1725 过 / 7 红 / 10 跳过，7 红为 ensure-electron 4、host-composition 2、intermittent-tools 1，与本次改动无关）。
2. **真实 profile 启动未做**：为守住“不碰真实数据”，未用真实 `%APPDATA%\Skylight` 启动，因此未观察真实 profile 下的 Chromium 运行态写入；安装器本身对真实 profile 零写入已通过逐行元数据比对证明。
3. **全量测试未在打包版重跑**：按卡片说明，`main` 已由评审独立跑过；本轮构建未发现源码漂移。
4. **关窗验收方式**：通过 `CloseMainWindow()`（等价点击窗口 ×）与 100 ms 轮询/窗口枚举验收，未模拟点击自绘标题栏按钮，也未覆盖渲染层 P6 确认路径；关窗后进程自然退出、退出码 0 且无任何错误窗口/新窗口。
5. **未签名**：安装包与 `Skylight.exe` 按约定保持未签名（electron-builder 跳过签名）。
6. **构建既有告警**：`package.json` 缺 `author` 字段（未改配置）；`duplicate dependency references debug@4.4.0`；`npm install` 有 5 条 deprecated 与 13 条 audit 告警（依赖既有状态）。
7. **冒烟隔离的边界**：临时 `HOME`/`USERPROFILE` 下 Electron 的 `app.getPath('appData')` 走临时 `AppData\Roaming`；真实 `%APPDATA%` 已被环境隔离排除在迁移检查之外。早期一次隔离参数不完整产生的 `Failed to get 'appData' path` 告警已在补齐目录后消失，最终两轮无 stderr 告警（其中一轮重定向捕获为空，最终一轮未重定向，以窗口枚举与退出码验收）。
8. **旧目录残留**：只记录未删除；卸载注册表项无旧 `dsh-pane` 残留；未 push / 未开 PR；未签名；未删除旧安装目录。

## 五、交付摘要

- 分支：`skylight-release-4`（基点 `main` = `ffcb2383502d7d4c209fe6bd2f58e2ae633ff02d`）
- 相对 `main` 的改动：仅新增 `deliverables/U-Skylight安装包四次重打与替换-自测记录.md`
- 产物 sha256：
  - `dist/Skylight-0.4.0-setup.exe`：`e90828b05e89bd5f1c0181e011b4a7ea5e1094cf27abc8be5edeb7b5edcfcd67`
  - `dist/win-unpacked/Skylight.exe`：`1ee8d49a7c50f1da4eda68134f89dad5666cd9c3065eaa662009b736e689a6e7`
  - `dist/win-unpacked/resources/app.asar`：`5590c62f1c6325ecd05eb1e0de0548800d44a93b4b8860524ffe102effed63da`
- 已装哈希核对：已装 `Skylight.exe` = `1ee8d49a7c50f1da4eda68134f89dad5666cd9c3065eaa662009b736e689a6e7`（= 构建产物）；已装 `app.asar` = `5590c62f1c6325ecd05eb1e0de0548800d44a93b4b8860524ffe102effed63da`（= 构建产物）；已装 asar 内四个关键文件哈希均 = `ffcb238` 源码。
- 安装：`/S` 静默覆盖，退出码 0，24,146 ms；快捷方式与注册表仅 Skylight。
- `/health`：HTTP 200，`ok:true`、`state:"running"`、`version:"0.4.0"`。
- 关窗验收：`CloseMainWindow()` 返回 `True`；**372 ms 进程树自然退出**；主进程退出码 **0**；**无错误框、无进程/发现文件残留、未强杀**（复跑 427 ms、退出码 0）。
- 真实数据：`%APPDATA%\Skylight` 顶层元数据四次逐行一致；`%LOCALAPPDATA%\skylight` 与 `~/.dsh` 在冒烟时间窗内一致；DSH 6 个 PID、Orca 原有 7 个 PID 不变。
- `client.js` 零漂移；`package-lock.json` 无 diff；`git status --short` 干净。
