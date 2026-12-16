# U-Skylight 安装包重打与替换 · 自测记录

- 日期：2026-12-16
- 分支：`skylight-release`（从 `main` `10e2a45` 切出）
- 基线：`main` = `10e2a45dc41460f848ad62382887d85d7882e231`（`docs(review): item 83 改名 Skylight 红线评审报告`），`git merge-base main HEAD` = `10e2a45`
- 提交：
  1. `a1264f9` `chore(package): repository.url 指向改名后的 skylight 仓库`
  2. 本记录对应提交：`docs(deliverables): Skylight 安装包重打与替换自测记录`
- 结论：**打包、本机安装替换、安装版启动与 `/health` 冒烟通过**；但**首次启动 userData 自动迁移在真实 Electron 中实测失败（EPERM）**，已如实记录并用等价手工搬迁恢复本机旧数据；该缺陷不在本卡可改源码范围，需后续修复（详见 §五）。

## 一、仓库改动与零漂移

- `package.json` 只改 `repository.url` 一行：
  - `https://github.com/yanen-bohoon/dsh-pane.git` → `https://github.com/yanen-bohoon/skylight.git`
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git diff --exit-code client.js` 退出码 0（零漂移）。
- `npm install`（Windows 侧 `cmd.exe`，node v24.15.0 / npm 11.12.1）安装 248 个包，退出码 0；未改动 `package-lock.json` 与 `client.js`（`git status --short` 仅见预期文件）。

## 二、构建与产物

- 构建命令：`cmd.exe /c "cd /d C:\Users\Administrator\orca\workspaces\dsh-io-workbench\needlefish && npm run dist:win"`（`electron-builder --win nsis`，electron-builder 26.18.1，Windows 10.0.19044）。
- 构建日志要点：`packaging platform=win32 arch=x64 electron=44.12.2 appOutDir=dist\win-unpacked`；`building target=nsis file=dist\Skylight-0.4.0-setup.exe`；`no code signing certificate configured, signing is skipped`（未签名，符合约定）；`author is missed in the package.json`（既有告警，未改字段）。
- 产物与 sha256：

| 产物 | 大小（字节） | sha256 |
|---|---:|---|
| `dist/Skylight-0.4.0-setup.exe` | 125,467,619 | `7c1d8091e2d9e774c7d41980fb91ec157e8d597cfd259cff6ecef70738c4eab6` |
| `dist/win-unpacked/Skylight.exe` | 247,711,232 | `acf36fff8b21ad94e68acb98af112eca9501a380a287d7701044b2f133c3ecd2` |
| `dist/win-unpacked/resources/app.asar` | 13,571,071 | `8a20735f66725a0c3b3ae0ce0a17d850e5f6d5b6e43fb8421b80dd9afb57cdad` |
| 工作区 `client.js`（对照） | 1,321,585 | `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463` |

- exe 版本资源（PowerShell `(Get-Item ...).VersionInfo`）：
  - `FileDescription : Skylight`
  - `ProductName : Skylight`
  - `FileVersion : 0.4.0`
  - `ProductVersion : 0.4.0.0`
  - `InternalName : Skylight`
  - `CompanyName : GitHub, Inc.`（Electron 默认）
- `app.asar` 内容核对（`@electron/asar` `extractFile`）：
  - `package.json`：`name=@local/skylight`、`version=0.4.0`、`productName=Skylight`、`repository.url=https://github.com/yanen-bohoon/skylight.git`
  - `client.js`：sha256 `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463`，与工作区一致。

## 三、本机安装替换

### 3.1 静默安装新包

- 命令：`Start-Process '...\dist\Skylight-0.4.0-setup.exe' -ArgumentList '/S' -Wait` → 退出码 0。
- 实际安装目录：`C:\Users\Administrator\AppData\Local\Programs\Skylight\`（含 `Skylight.exe`、`Uninstall Skylight.exe`、`resources\app.asar` 等）。
- 开始菜单生成：`C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Skylight.lnk`。
- 同时生成更新器缓存：`C:\Users\Administrator\AppData\Local\@localskylight-updater\installer.exe`（electron-builder 安装器行为）。

### 3.2 静默卸载旧 dsh-pane

- 命令：`Start-Process 'C:\Users\Administrator\AppData\Local\Programs\dsh-pane\Uninstall dsh-pane.exe' -ArgumentList '/S' -Wait` → 退出码 0。
- 轮询 1 秒后 `%LOCALAPPDATA%\Programs\dsh-pane` 目录消失；卸载器同时移除了开始菜单 `dsh-pane.lnk`。
- 桌面 `Desktop\dsh-pane.lnk` 仍残留，已手动删除。

### 3.3 快捷方式核对

- 桌面新建 `C:\Users\Administrator\Desktop\Skylight.lnk`（WScript.Shell）：
  - `TargetPath = C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`
  - `WorkingDirectory = C:\Users\Administrator\AppData\Local\Programs\Skylight`
  - `IconLocation = C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe,0`
- 开始菜单 `Skylight.lnk`：`Target` / `WorkingDirectory` / `Icon` 同上（指向新 exe，工作目录为安装目录）。
- `Desktop\dsh-pane.lnk` 不存在；开始菜单 `dsh-pane.lnk` 不存在。
- `%LOCALAPPDATA%\Programs\dsh-pane` 不存在；`%LOCALAPPDATA%\Programs\Skylight` 存在。

### 3.4 安装目录与产物哈希一致性

| 文件 | 安装目录 sha256 | `dist/win-unpacked` sha256 | 一致 |
|---|---|---|---|
| `Skylight.exe` | `acf36fff8b21ad94e68acb98af112eca9501a380a287d7701044b2f133c3ecd2` | `acf36fff8b21ad94e68acb98af112eca9501a380a287d7701044b2f133c3ecd2` | 是 |
| `resources/app.asar` | `8a20735f66725a0c3b3ae0ce0a17d850e5f6d5b6e43fb8421b80dd9afb57cdad` | `8a20735f66725a0c3b3ae0ce0a17d850e5f6d5b6e43fb8421b80dd9afb57cdad` | 是 |

### 3.5 卸载注册表项

- 查询 HKCU/HKLM（含 WOW6432Node）`...\CurrentVersion\Uninstall\*`：
  - 仅存在 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\*` → `DisplayName=Skylight 0.4.0`、`DisplayVersion=0.4.0`、`UninstallString="C:\Users\Administrator\AppData\Local\Programs\Skylight\Uninstall Skylight.exe" /currentuser`（`InstallLocation` 为空）。
  - 旧 `dsh-pane` 卸载项已随卸载器清除，无残留。

## 四、安装版冒烟

### 4.1 首次启动（安装后的真实首次启动）

- 启动：安装目录 `Skylight.exe`（非开发版 electron）。
- 进程：`Get-Process` 显示 `ProcessName=Skylight`、`Description=Skylight`、主进程 `MainWindowTitle=Skylight`、`Path=C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`；子进程为 GPU / utility / renderer / host（`app.asar\app\main.mjs --shell=never`）。
- 宿主发现文件：`%LOCALAPPDATA%\skylight\host-53524-qfhqjsz6.json`，`url=http://127.0.0.1:55478`；`/health` 返回 200，正文：
  `{"ok":true,"pid":53524,"state":"running","startedAt":1797462366393,"protocol":2,"version":"0.4.0"}`
- `%LOCALAPPDATA%\skylight\host.lock.json` 中 pipe 为 `\\.\pipe\skylight.73d43c3e9117`（新名管道）。
- **userData 迁移未发生**：`%APPDATA%\dsh-pane` 原样保留（15 MB，mtime 仍为 13:32），`%APPDATA%\Skylight` 是 Electron 新建的空 profile（仅 Chromium 缓存文件）。

### 4.2 迁移失败诊断（第二次启动，捕获 stderr）

- 将首次启动生成的空 `%APPDATA%\Skylight` 移走后再次启动安装版，stderr 捕获到：
  `[shell] userData 目录迁移失败（EPERM），继续启动`
- 时间线：主进程启动 7:07:28，`%APPDATA%\Skylight` 目录创建时间 7:07:28；`%APPDATA%\dsh-pane` 未变。宿主 `/health` 仍为 200（`http://127.0.0.1:55610`）。
- 对照实验：关闭应用且目标不存在时，PowerShell `Rename-Item dsh-pane -> Skylight-probe -> dsh-pane` 成功，说明旧目录本身未被占用；失败发生在启动期间（疑似 Electron/Chromium 启动早期并发创建 `%APPDATA%\Skylight`，与整目录 `rename` 竞争，Windows 目标已存在时 `MoveFileEx` 返回 EPERM；`exists(current)` 检查与 `rename` 之间被抢先创建）。
- 两次在 `%APPDATA%\Skylight` 不存在的前提下启动均失败，非偶发。

### 4.3 等价手工搬迁（本机数据恢复）

- 因本卡禁止改源码，关闭本次启动的 Skylight 进程树后，按迁移的等价语义手工搬迁：
  1. 将新生成的空 profile 移到临时备份：`%LOCALAPPDATA%\Temp\skylight-firstrun-profile`、`skylight-second-profile`、`skylight-third-profile`；
  2. PowerShell `Rename-Item C:\Users\Administrator\AppData\Roaming\dsh-pane -> Skylight` 成功；
  3. 核对 `%APPDATA%\Skylight` 15 MB，旧 `Local Storage\leveldb\000005.ldb`（12-15 15:58）等原文件均在，`%APPDATA%\dsh-pane` 不存在。

### 4.4 搬迁后重启安装版验证

- 启动安装目录 `Skylight.exe`：主进程 PID 69528，`ProcessName=Skylight`、`Description=Skylight`、`MainWindowTitle=Skylight`、路径为安装目录。
- 发现文件：`%LOCALAPPDATA%\skylight\host-57640-qwurwya8.json` + `host.lock.json`（pid 57640），`url=http://127.0.0.1:55888`；`/health` 返回 200，正文：
  `{"ok":true,"pid":57640,"state":"running","startedAt":1797462629999,"protocol":2,"version":"0.4.0"}`
- userData：`%APPDATA%\dsh-pane` 不存在；`%APPDATA%\Skylight` 存在且使用旧 profile（`Local Storage\leveldb\LOG` 更新至 23:10:30、`Preferences` 更新至 23:10:40，旧 `000005.ldb` 仍在）。
- 关闭：`CloseMainWindow()` 15 秒内未退出，改用 `Stop-Process -Name Skylight -Force` 仅结束本次启动的 Skylight 进程树；之后 `Skylight=0`、`dsh-pane=0`，`DeepSeek Harness=6`、`Orca=7` 未受影响。`%LOCALAPPDATA%\skylight` 中本次启动的发现文件已随退出清除，另清理了诊断轮次强制结束遗留的 `host-47024-to5sqc8g.json`。

### 4.5 旧名目录/管道观察（只记录，不删）

- `%LOCALAPPDATA%\io-workbench`：存在，3 个 12-14 的旧 `host-*.json`。
- `%LOCALAPPDATA%\dsh-serial-log`：存在，3 个 12-13/12-14 的旧 `cli-*.json`。
- `%LOCALAPPDATA%\dsh-pane`：存在，旧图标缓存（`dsh-pane.ico` 等）。
- `%LOCALAPPDATA%\@localdsh-serial-log-updater`：存在，旧更新器缓存 `installer.exe`（125,456,385 字节）。
- `%LOCALAPPDATA%\skylight-cli`：不存在（launcher 偏好未生成时正常缺失）。

## 五、遗留与说明

1. **自动 userData 迁移缺陷（需后续修复）**：`shell/main.mjs` 的 `migrateUserDataDirectory` 在真实 Electron 启动中因 `%APPDATA%\Skylight` 被 Electron/Chromium 早期创建（或与 `rename` 竞争）而报 EPERM，无法完成 `%APPDATA%\dsh-pane` → `%APPDATA%\Skylight` 搬迁；单元测试只覆盖了隔离目录场景。本卡禁止改源码，故未修复；建议后续卡片处理（如迁移前确保目标不存在、对目标已存在/EPERM 做重试或判定，或在 Electron 创建 userData 前完成搬迁），并补真实启动调用点测试。
2. **本机已手工等价搬迁**：当前机器上 `%APPDATA%\dsh-pane` 已不存在，`%APPDATA%\Skylight` 含原 15 MB 数据；临时备份 `%LOCALAPPDATA%\Temp\skylight-*-profile` 为本次测试产生的空 profile，可后续清理。
3. **未签名**：安装包与 `Skylight.exe` 按约定保持未签名（electron-builder 跳过签名）。
4. **构建既有告警**：`package.json` 缺 `author` 字段（未改配置）。
5. **旧目录残留**：`%LOCALAPPDATA%\io-workbench`、`%LOCALAPPDATA%\dsh-serial-log`、`%LOCALAPPDATA%\dsh-pane`、`%LOCALAPPDATA%\@localdsh-serial-log-updater` 按卡片要求只记录未删除；卸载注册表项无旧 `dsh-pane` 残留。
6. **关闭方式**：`CloseMainWindow()` 在本次环境未触发退出，使用 `Stop-Process` 结束自己启动的 Skylight 进程树，未触碰 DSH/Orca。

## 六、交付摘要

- 分支：`skylight-release`
- 相对 `main` 的改动：`package.json` 的 `repository.url` 一行 + 新增 `deliverables/U-Skylight安装包重打与替换-自测记录.md`
- `client.js` 零漂移；`package-lock.json` 无 diff；工作区干净。
