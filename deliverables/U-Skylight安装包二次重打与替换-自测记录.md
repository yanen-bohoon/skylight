# U-Skylight 安装包二次重打与替换 · 自测记录

- 日期：2026-12-17
- 分支：`skylight-release-2`（从 `main` `b5c8ec7` 切出）
- 基点核对：
  - `git rev-parse HEAD` = `b5c8ec730986a78a5d9cd7c2ec2501a085e686ac`
  - `git rev-parse main` = `b5c8ec730986a78a5d9cd7c2ec2501a085e686ac`
  - `git merge-base main HEAD` = `b5c8ec730986a78a5d9cd7c2ec2501a085e686ac`
  - `main` 未前进，无需 `git merge --ff-only main`。
- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\telescopefish`
- 结论：**构建、asar 内修复模块核对、本机覆盖安装、安装版启动与 `/health` 冒烟均通过**；安装包内 `shell/userdata-migration.mjs` 与 `main` 修复提交 `4ee3505` 的源码哈希一致。真实 `%APPDATA%\Skylight` 全程未被安装器改动；冒烟启动只产生 Chromium 运行时缓存写入。关闭时观察到既有主进程 `WebContents.send` 异常弹窗（与本次迁移修复无关，见 §五）。

## 一、构建

### 1.1 命令与环境

- 构建命令（WSL 内用绝对路径 `/mnt/c/Windows/System32/cmd.exe` 调起）：
  `cmd.exe /d /s /c "cd /d C:\Users\Administrator\orca\workspaces\dsh-io-workbench\telescopefish && npm install && npm run dist:win"`
- 环境：Node v24.15.0 / npm 11.12.1 / electron-builder 26.18.1 / Windows 10.0.19044 / Electron 44.12.2。
- `npm install`：`added 248 packages, and audited 358 packages in 10s`，退出码 0；`postinstall` 的 `ensure-electron` 报告 electron 已就绪；出现 4 条 deprecated 告警与 13 条 audit 告警（不阻断构建）。
- `npm run dist:win`（`electron-builder --win nsis`）退出码 0。日志要点：
  - `packaging platform=win32 arch=x64 electron=44.12.2 appOutDir=dist\win-unpacked`
  - 原生依赖重建：`@serialport/bindings-cpp`、`cpu-features` 完成
  - `no code signing certificate configured, signing is skipped`（未签名，符合约定）
  - `author is missed in the package.json`（既有告警，未改配置）
  - `building target=nsis file=dist\Skylight-0.4.0-setup.exe archs=x64 oneClick=false perMachine=false`

### 1.2 零漂移

- `node scripts/build-client.mjs` → `client.js generated regions already up to date`。
- `git diff --exit-code client.js` 退出码 0；`git status --short` 无输出；`git diff --stat` 无 diff（`package-lock.json` 未被 `npm install` 改动）。
- 工作区 `client.js` sha256：`df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463`（与上一轮一致）。

### 1.3 产物大小与 sha256

| 产物 | 大小（字节） | sha256 |
|---|---:|---|
| `dist/Skylight-0.4.0-setup.exe` | 125,470,934 | `d29f18333797d2dbf70fdbc1c83f6c7f1024ac114d99b2887ff59cc7284cd152` |
| `dist/win-unpacked/Skylight.exe` | 247,711,232 | `44ec5c8b815825c9c84ef77b9f225d052d64f41b866e7599ff5d24ed730a9261` |
| `dist/win-unpacked/resources/app.asar` | 13,582,473 | `2dce9c1b424781769d92aad76d90d8e15efc5c515079ef8b98e96046c3bd1753` |
| 工作区 `client.js`（对照） | 1,321,585 | `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463` |

（另生成 `dist/Skylight-0.4.0-setup.exe.blockmap` 133,190 字节，sha256 `9725680a9846c7c539cadef9e69347298bf01978bdb30386db03deba71cc20fa`。）

### 1.4 exe 版本资源与 asar 内修复模块

- 构建产物 `dist/win-unpacked/Skylight.exe` 的 `VersionInfo`：
  - `FileDescription : Skylight`
  - `ProductName : Skylight`
  - `FileVersion : 0.4.0`
  - `ProductVersion : 0.4.0.0`
  - `InternalName : Skylight`
  - `CompanyName : GitHub, Inc.`
- asar 清单：`npx asar list dist\win-unpacked\resources\app.asar | findstr /i userdata-migration` 输出 `\shell\userdata-migration.mjs`。
- `@electron/asar` `extractFile` 提取并计算 sha256：

| asar 内文件 | 大小（字节） | sha256 | 与工作区源码一致 |
|---|---:|---|---|
| `package.json` | 934 | `7312c649d12c66eb46bea9e3030ae3b123a29febd0f1b02de78e1e3a42db3035` | `name=@local/skylight`、`version=0.4.0`、`productName=Skylight`、`repository.url=https://github.com/yanen-bohoon/skylight.git` |
| `shell/userdata-migration.mjs` | 13,878 | `a9c6b49962593599e4da9d80537f22d5bb4edcb375f13b5f0fd2d053ab16c7bf` | 是（工作区同哈希） |
| `shell/main.mjs` | 35,704 | `fa9cef826ecc6981163dc9b41cf5550cdacd67d0064adcd0bfe8ac105c5c1c06` | 是（工作区同哈希） |
| `client.js` | 1,321,585 | `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463` | 是（工作区同哈希） |

## 二、本机安装替换

### 2.1 覆盖安装

- 安装前本机已装上一轮包（`%LOCALAPPDATA%\Programs\Skylight`），无 Skylight / dsh-pane 进程在运行。
- 命令：`Start-Process '...\dist\Skylight-0.4.0-setup.exe' -ArgumentList '/S' -Wait -PassThru`
- 结果：`ExitCode=0`，耗时 `26187 ms`（约 26.2 秒），未超过 5 分钟上限。
- 安装目录 `%LOCALAPPDATA%\Programs\Skylight` 被覆盖更新（文件时间 2026-12-17 08:32–08:33）；无需卸载旧 `dsh-pane`（上一轮已不存在）。

### 2.2 安装前后对比

| 项目 | 安装前 | 安装后 | 结论 |
|---|---|---|---|
| `Skylight.exe` 大小 / sha256 | 247,711,232 / `acf36fff8b21ad94e68acb98af112eca9501a380a287d7701044b2f133c3ecd2` | 247,711,232 / `44ec5c8b815825c9c84ef77b9f225d052d64f41b866e7599ff5d24ed730a9261` | 与 `dist/win-unpacked/Skylight.exe` 一致 |
| `resources/app.asar` 大小 / sha256 | 13,571,071 / `8a20735f66725a0c3b3ae0ce0a17d850e5f6d5b6e43fb8421b80dd9afb57cdad` | 13,582,473 / `2dce9c1b424781769d92aad76d90d8e15efc5c515079ef8b98e96046c3bd1753` | 与 `dist/win-unpacked/resources/app.asar` 一致 |

- 已安装 `app.asar` 校验（`@electron/asar` 直接读安装目录）：
  - 清单含 `\shell\userdata-migration.mjs`；
  - 提取哈希：`shell/userdata-migration.mjs` = `a9c6b49962593599e4da9d80537f22d5bb4edcb375f13b5f0fd2d053ab16c7bf`（= 源码）、`shell/main.mjs` = `fa9cef826ecc6981163dc9b41cf5550cdacd67d0064adcd0bfe8ac105c5c1c06`（= 源码）、`client.js` = `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463`（= 工作区）、`package.json` 为 `@local/skylight` 0.4.0 / `Skylight`。
  - 已安装 exe `VersionInfo`：`FileDescription=Skylight`、`ProductName=Skylight`、`FileVersion=0.4.0`、`ProductVersion=0.4.0.0`、`InternalName=Skylight`。
  - 冒烟结束后再次核对安装目录 exe / asar sha256 未变。
- 快捷方式（WScript.Shell 读取）：
  - 桌面 `C:\Users\Administrator\Desktop\Skylight.lnk`：`TargetPath=C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`、`WorkingDirectory=C:\Users\Administrator\AppData\Local\Programs\Skylight`、`IconLocation=...\Skylight.exe,0`；文件未重写（LastWrite 仍为 07:05:39），指向新 exe 路径。
  - 开始菜单 `...\Start Menu\Programs\Skylight.lnk`：同上目标/工作目录/图标；安装器重建（LastWrite 08:33:33）。
  - 桌面与开始菜单的 `dsh-pane.lnk` 均不存在（MISSING）。
- 注册表卸载项（HKCU / HKLM / WOW6432Node `...\CurrentVersion\Uninstall\*` 过滤 `Skylight|dsh-pane|dsh-serial|io-workbench`）：
  - 仅 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\44e2f3b8-26e9-5190-8ef7-f4d54d85aff0`：`DisplayName=Skylight 0.4.0`、`DisplayVersion=0.4.0`、`InstallLocation=`（空）、`UninstallString="C:\Users\Administrator\AppData\Local\Programs\Skylight\Uninstall Skylight.exe" /currentuser`。
  - 无旧 `dsh-pane` 条目；安装前后该项完全一致。
- 旧 `dsh-pane` 不回流：
  - `%LOCALAPPDATA%\Programs\dsh-pane` 不存在；
  - 桌面/开始菜单 `dsh-pane.lnk` 不存在；
  - 注册表无 `dsh-pane` 卸载项；
  - 旧数据/缓存目录按卡片要求只记录未清理：`%LOCALAPPDATA%\io-workbench`、`%LOCALAPPDATA%\dsh-serial-log`、`%LOCALAPPDATA%\dsh-pane`、`%LOCALAPPDATA%\@localdsh-serial-log-updater` 仍存在；`%LOCALAPPDATA%\skylight-cli` 不存在。
- 真实 `%APPDATA%\Skylight` 未被安装器改动：
  - 安装前（08:30:03）与安装后（08:33:45）分别记录顶层条目元数据（名称、类型、文件大小、mtime，未读取文件内容）并逐行比对：**完全一致**。
  - 目录自身 mtime 保持 `2026-12-17T07:10:48.7815928+08:00`；21 个顶层条目（含 `Local Storage`、`Preferences`、`Local State`、`Network` 等）的大小与 mtime 均未变化。
  - `%APPDATA%\dsh-pane` 安装前后均为不存在。

## 三、安装版冒烟

### 3.1 启动与发现

- 启动：`%LOCALAPPDATA%\Programs\Skylight\Skylight.exe`（安装版，主进程 PID 15100）。
- 进程：`Get-Process` 共 5 个 `Skylight` 进程，`ProcessName=Skylight`、`Path=C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`；主进程 `MainWindowTitle=Skylight`。
- 发现文件：`%LOCALAPPDATA%\skylight\host-68064-wxolkvph.json`（219 字节），关键字段：`pid=68064`、`url=http://127.0.0.1:63204`、`protocol=2`、`lock=C:\Users\Administrator\AppData\Local\skylight\host.lock.json`（一次性 token 字段略）；同时生成 `host.lock.json`。
- `/health`：`Invoke-WebRequest http://127.0.0.1:63204/health` 返回 **HTTP 200**，正文：
  `{"ok":true,"pid":68064,"state":"running","startedAt":1797467650722,"protocol":2,"version":"0.4.0"}`

### 3.2 关闭与残留

- 关闭尝试：对主窗口（PID 15100，`MainWindowHandle=6626430`，标题 `Skylight`）调用 `CloseMainWindow()`，返回 `True`；等待 15 秒后进程树仍未退出。
- 关闭期间弹出 Electron 主进程未捕获异常对话框：`TypeError: Object has been destroyed at WebContents.send (node:electron/js2c/browser_init:...)`，调用栈来自 `app.asar` 内 `shell/main.mjs` 的 `skylight:subscribe` 主机订阅回调（`carrier.socket` 的 `message`/`close` 监听直接 `event.sender.send(...)`，窗口销毁后未做 `isDestroyed` 保护，源码 `shell/main.mjs:676-677`）。该问题在 `main` 既有代码中，与本次 userData 迁移修复无关；本卡不改源码，仅如实记录。
- 15 秒未退出后按约定执行 `Stop-Process -Name Skylight -Force`（08:34:27.895），2 秒后复查：
  - `Skylight` 进程数 = 0，`dsh-pane` 进程数 = 0（残留 0）；
  - `%LOCALAPPDATA%\skylight` 目录内发现文件计数 = 0（发现文件随退出清除）；
  - `DeepSeek Harness` 进程数：启动前 6 → 关闭后 6；`Orca`：启动前 7 → 关闭后 7（全程未触碰/未重启 DSH 或 Orca；观测期间 DSH 进程数曾在 7/6/7 间自然波动，非本次操作导致）。
- 冒烟后 `%APPDATA%\Skylight` 顶层元数据变化（应用运行产生的 Chromium 运行时缓存，未读取内容）：
  - 仅 `blob_storage`（mtime → 08:34:10）、`DIPS-wal`（24,752 → 32,992 字节，mtime → 08:34:11）、`Session Storage`（mtime → 08:34:11）及目录自身 mtime（→ 08:34:12）变化；
  - `Local Storage`、`Preferences`、`Local State`、`Network`、`Cache` 等其余条目大小与 mtime 不变；`%APPDATA%\dsh-pane` 仍不存在。

## 四、未验证项与边界

1. **真实 profile 首次迁移未在本机重跑**：按卡片要求不得读写/删除/改名真实 `%APPDATA%\Skylight`，且 Electron 44 不认 `APPDATA` 环境变量覆盖（已实测），无法在真实机器上安全隔离出“无新目录”的首次启动场景。首次迁移由仓库内真实 Electron 集成测试 `test/userdata-migration-electron.test.mjs`（临时 appData）覆盖；本轮只证明“安装包里的代码 = 通过测试的代码”：已安装 `app.asar` 含 `shell/userdata-migration.mjs`，其内容哈希与 `main` 源码一致，`shell/main.mjs`、`client.js` 亦与源码/构建产物一致，且安装目录 exe/asar 与构建产物哈希一致。
2. **全量测试未重跑**：按卡片说明，`main` 已由评审独立跑过（1669 总 / 1649 过 / 10 红基线 / 10 跳过）。本轮构建未发现源码漂移。
3. **未签名**：安装包与 `Skylight.exe` 按约定保持未签名（electron-builder 跳过签名）。
4. **构建既有告警**：`package.json` 缺 `author` 字段（未改配置）；`npm install` 有 13 条 audit 告警（依赖既有状态）。
5. **关闭路径异常弹窗**：§3.2 所述 `WebContents.send` 于窗口销毁后抛 `Object has been destroyed` 的既有问题不在本卡修复范围，需后续卡片处理。
6. **旧目录残留**：`%LOCALAPPDATA%\io-workbench`、`%LOCALAPPDATA%\dsh-serial-log`、`%LOCALAPPDATA%\dsh-pane`、`%LOCALAPPDATA%\@localdsh-serial-log-updater` 只记录未删除；卸载注册表项无旧 `dsh-pane` 残留。

## 五、交付摘要

- 分支：`skylight-release-2`（基点 `main` = `b5c8ec730986a78a5d9cd7c2ec2501a085e686ac`）
- 相对 `main` 的改动：仅新增 `deliverables/U-Skylight安装包二次重打与替换-自测记录.md`
- `client.js` 零漂移；`package-lock.json` 无 diff；`git status --short` 干净。
