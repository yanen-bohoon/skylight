# U-Skylight 安装包三次重打与替换 · 自测记录

- 日期：2026-12-17
- 分支：`skylight-release-3`（从 `main` `dda1bc9` 切出）
- 基点核对：
  - `git rev-parse HEAD` = `dda1bc95a86b8babfe02ad4858d3dd5205ebdae1`
  - `git rev-parse main` = `dda1bc95a86b8babfe02ad4858d3dd5205ebdae1`
  - `git merge-base main HEAD` = `dda1bc95a86b8babfe02ad4858d3dd5205ebdae1`
  - `main` 未前进，无需 `git merge --ff-only main`。基点 `dda1bc9` 含 item 87 关窗修复 `1fdf809` 与红线评审报告 `24b6eb9`。
- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\redfish`
- 结论：**构建、asar 内关窗修复代码核对、本机覆盖安装、安装版启动与 `/health`、关窗干净退出验收均通过**。安装版关窗 334 ms 进程树自然退出、主进程退出码 0、无 Electron 未捕获异常弹窗、无进程/发现文件残留、未强杀；`%APPDATA%\Skylight` 安装前后顶层元数据完全一致，冒烟只产生 Chromium 运行时状态写入（`Preferences` 仅 mtime 更新、大小不变，见 §3.3）。

## 一、构建

### 1.1 命令与环境

- 构建命令（WSL 内用绝对路径 `/mnt/c/Windows/System32/cmd.exe` 调起）：
  `cmd.exe /d /s /c "cd /d C:\Users\Administrator\orca\workspaces\dsh-io-workbench\redfish && npm install && npm run dist:win"`
- 环境：Node v24.15.0 / npm 11.12.1 / electron-builder 26.18.1 / Windows 10.0.19044 / Electron 44.12.2。
- 构建耗时：2026-12-17 09:39:50–09:41:45（+08:00），整体退出码 0。
- `npm install`：`added 248 packages, and audited 358 packages in 11s`，退出码 0；`postinstall` 的 `ensure-electron` 报告 electron 已就绪；出现 4 条 deprecated 告警与 13 条 audit 告警（12 moderate / 1 high，不阻断构建）。
- `npm run dist:win`（`electron-builder --win nsis`）退出码 0。日志要点：
  - `electron-builder version=26.18.1 os=10.0.19044`
  - `author is missed in the package.json`（既有告警，未改配置）
  - 原生依赖重建：`@serialport/bindings-cpp`、`cpu-features` 完成
  - `packaging platform=win32 arch=x64 electron=44.12.2 appOutDir=dist\win-unpacked`
  - `duplicate dependency references dependencies=["debug@4.4.0","debug@4.4.0","debug@4.4.0"]`（既有告警）
  - `updating asar integrity executable resource executablePath=dist\win-unpacked\Skylight.exe`
  - `no code signing certificate configured, signing is skipped`（未签名，符合约定）
  - `building target=nsis file=dist\Skylight-0.4.0-setup.exe archs=x64 oneClick=false perMachine=false`
  - `building block map blockMapFile=dist\Skylight-0.4.0-setup.exe.blockmap`

### 1.2 零漂移

- `node scripts/build-client.mjs` → `client.js generated regions already up to date`（退出码 0）。
- `git diff --exit-code client.js` 退出码 0；`git status --short` 无输出；`git diff --stat` 无 diff；`git diff --exit-code package-lock.json` 退出码 0（`package-lock.json` 无 diff）。
- 工作区 `client.js` sha256：`df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463`（1,321,585 字节，与上一轮一致）。

### 1.3 产物大小与 sha256

| 产物 | 大小（字节） | sha256 |
|---|---:|---|
| `dist/Skylight-0.4.0-setup.exe` | 125,472,349 | `fb1c9ed4351432ab6f0261422285f5b938918f8a267e9162105f3696524fc5c7` |
| `dist/win-unpacked/Skylight.exe` | 247,711,232 | `4d3ef8f51f40727702b0b31af1dac55d520301466b5f140773729ce519e465a5` |
| `dist/win-unpacked/resources/app.asar` | 13,588,763 | `425007493e45d4ea4fa2c48536f29e01ae50f0ba990ef2becd0c7d85ea927619` |
| 工作区 `client.js`（对照） | 1,321,585 | `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463` |

（另生成 `dist/Skylight-0.4.0-setup.exe.blockmap` 133,258 字节，sha256 `269fbd63461f126744943c165f467ded69451879441f0aacb57fcf3cf88769b9`。）

### 1.4 exe 版本资源与 asar 内代码核对

- 构建产物 `dist/win-unpacked/Skylight.exe` 的 `VersionInfo`：
  - `FileDescription : Skylight`
  - `ProductName : Skylight`
  - `FileVersion : 0.4.0`
  - `ProductVersion : 0.4.0.0`
  - `InternalName : Skylight`
  - `CompanyName : GitHub, Inc.`
  - `LegalCopyright : Copyright © 2026 Skylight`
- asar 清单：`node_modules\.bin\asar.cmd list dist\win-unpacked\resources\app.asar` 共 940 条目；`findstr /i userdata-migration` 输出 `\shell\userdata-migration.mjs`。
  - 仓库 `test/` 未打入 asar（无 `\test\` 下仓库测试条目）；仅存在上游依赖源码 `\node_modules\cpu-features\deps\cpu_features\test\` 下 3 个文件（`CMakeLists.txt`、`filesystem_for_testing.h`、`hwcaps_for_testing.h`），与既有打包口径一致。
- `@electron/asar` `extractFile` 提取并计算 sha256：

| asar 内文件 | 大小（字节） | sha256 | 与工作区/源码一致 |
|---|---:|---|---|
| `package.json` | 934 | `7312c649d12c66eb46bea9e3030ae3b123a29febd0f1b02de78e1e3a42db3035` | 打包裁剪后的 `package.json`：`name=@local/skylight`、`version=0.4.0`、`productName=Skylight`（与上一轮一致） |
| `shell/main.mjs` | 41,998 | `a2c6e877d86772dfda7c0d843fef43593cbf879229a55282fa0d3f850ea23192` | 是（工作区同哈希；且 = `git show dda1bc9:shell/main.mjs` = `git show 1fdf809:shell/main.mjs`，含关窗修复） |
| `shell/userdata-migration.mjs` | 13,878 | `a9c6b49962593599e4da9d80537f22d5bb4edcb375f13b5f0fd2d053ab16c7bf` | 是（工作区同哈希，= `dda1bc9` 源码） |
| `client.js` | 1,321,585 | `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463` | 是（工作区同哈希） |

- 说明：`shell/main.mjs` 由上一轮的 35,704 字节增至 41,998 字节，对应 `1fdf809` 的 `sendToSender` 与订阅生命周期收尾修复。

## 二、本机安装替换

### 2.1 覆盖安装

- 安装前确认无 Skylight / dsh-pane 进程（`Skylight: 0`、`dsh-pane: 0`）；本机已装上一轮包（`%LOCALAPPDATA%\Programs\Skylight`）。
- 安装前记录（09:39:37 +08:00）：
  - `%LOCALAPPDATA%\Programs\Skylight\Skylight.exe`：247,711,232 字节 / `44ec5c8b815825c9c84ef77b9f225d052d64f41b866e7599ff5d24ed730a9261`（mtime 2026-12-17T08:32:28+08:00，与上一轮自测记录一致）
  - `%LOCALAPPDATA%\Programs\Skylight\resources\app.asar`：13,582,473 字节 / `2dce9c1b424781769d92aad76d90d8e15efc5c515079ef8b98e96046c3bd1753`
- 命令：`Start-Process 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\redfish\dist\Skylight-0.4.0-setup.exe' -ArgumentList '/S' -Wait -PassThru`
- 结果：`ExitCode=0`，耗时 `25159 ms`（约 25.2 秒；09:43:19.601 → 09:43:44.766 +08:00），未超过 5 分钟上限。

### 2.2 安装前后对比

| 项目 | 安装前 | 安装后 | 结论 |
|---|---|---|---|
| `Skylight.exe` 大小 / sha256 | 247,711,232 / `44ec5c8b815825c9c84ef77b9f225d052d64f41b866e7599ff5d24ed730a9261` | 247,711,232 / `4d3ef8f51f40727702b0b31af1dac55d520301466b5f140773729ce519e465a5` | 与 `dist/win-unpacked/Skylight.exe` 一致 |
| `resources/app.asar` 大小 / sha256 | 13,582,473 / `2dce9c1b424781769d92aad76d90d8e15efc5c515079ef8b98e96046c3bd1753` | 13,588,763 / `425007493e45d4ea4fa2c48536f29e01ae50f0ba990ef2becd0c7d85ea927619` | 与 `dist/win-unpacked/resources/app.asar` 一致 |

- 已安装 `app.asar` 校验（`@electron/asar` 直接读安装目录）：
  - 清单 940 条目，含 `\shell\userdata-migration.mjs`；
  - 提取哈希：`shell/main.mjs` = `a2c6e877d86772dfda7c0d843fef43593cbf879229a55282fa0d3f850ea23192`（= 源码，含关窗修复）、`shell/userdata-migration.mjs` = `a9c6b49962593599e4da9d80537f22d5bb4edcb375f13b5f0fd2d053ab16c7bf`（= 源码）、`client.js` = `df5b5de0e9951b7792a154e3834a9ffd50f78771a551caabcf3d014ffcebc463`（= 工作区）、`package.json` 为 `@local/skylight` 0.4.0 / `Skylight`。
  - 已安装 exe `VersionInfo`：`FileDescription=Skylight`、`ProductName=Skylight`、`FileVersion=0.4.0`、`ProductVersion=0.4.0.0`、`InternalName=Skylight`。
  - 冒烟结束后（09:45:13）再次核对安装目录 exe / asar sha256 未变。
- 快捷方式（WScript.Shell 读取）：
  - 桌面 `C:\Users\Administrator\Desktop\Skylight.lnk`：`TargetPath=C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`、`WorkingDirectory=C:\Users\Administrator\AppData\Local\Programs\Skylight`、`IconLocation=...\Skylight.exe,0`；文件未重写（LastWrite 仍为 07:05:39），指向新 exe 路径。
  - 开始菜单 `...\Start Menu\Programs\Skylight.lnk`：同上目标/工作目录/图标；安装器重建（LastWrite 09:43:44）。
  - 桌面与开始菜单的 `dsh-pane.lnk` 均不存在（MISSING）。
- 注册表卸载项（HKCU / HKLM / WOW6432Node `...\CurrentVersion\Uninstall\*` 过滤 `Skylight|dsh-pane|dsh-serial|io-workbench`）：
  - 仅 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\44e2f3b8-26e9-5190-8ef7-f4d54d85aff0`：`DisplayName=Skylight 0.4.0`、`DisplayVersion=0.4.0`、`InstallLocation=`（空）、`UninstallString="C:\Users\Administrator\AppData\Local\Programs\Skylight\Uninstall Skylight.exe" /currentuser`。
  - 无旧 `dsh-pane` 条目；安装前后该项完全一致。
- 旧残留目录（只记录，未删除）：
  - `%LOCALAPPDATA%\io-workbench` 存在（顶层 15 项，mtime 2026-12-16T16:46:30+08:00）
  - `%LOCALAPPDATA%\dsh-serial-log` 存在（顶层 12 项，mtime 2026-12-17T07:00:25+08:00）
  - `%LOCALAPPDATA%\dsh-pane` 存在（顶层 13 项，mtime 2026-12-16T16:52:00+08:00）
  - `%LOCALAPPDATA%\@localdsh-serial-log-updater` 存在（顶层 1 项，mtime 2026-12-16T13:57:44+08:00）
  - `%LOCALAPPDATA%\skylight-cli` 不存在；`%LOCALAPPDATA%\Programs\dsh-pane` 不存在；安装前后与冒烟后均无变化。
- 真实 `%APPDATA%\Skylight` 未被安装器改动：
  - 安装前（09:39:37）与安装后（09:43:54）分别记录顶层条目元数据（名称、类型、文件大小、mtime，未读取文件内容）并逐行比对：**完全一致**。
  - 目录自身 mtime 保持 `2026-12-17T08:34:12.1330284+08:00`；21 个顶层条目（含 `Local Storage`、`Preferences`、`Local State`、`Network` 等）的大小与 mtime 均未变化。
  - `%APPDATA%\dsh-pane` 安装前后均为不存在。

## 三、安装版冒烟

### 3.1 启动与发现

- 启动：`%LOCALAPPDATA%\Programs\Skylight\Skylight.exe`（安装版，09:44:50.380 +08:00 启动，主进程 PID 23772）。
- 窗口与发现：启动后 2,356 ms 等到主窗口与发现文件；主窗口 PID 23772、`MainWindowHandle=29429538`、`MainWindowTitle=Skylight`。
- 进程树（`Win32_Process`，共 5 个 `Skylight` 进程，路径均为安装目录 `...\AppData\Local\Programs\Skylight\Skylight.exe`）：
  - `23772`（主进程，无附加参数）
  - `61188`（`--type=renderer`）
  - `62532`（`--type=utility --utility-sub-type=network.mojom.NetworkService`）
  - `68724`（`--type=gpu-process`）
  - `70240`（主机：`...\resources\app.asar\app\main.mjs --shell=never`）
- 发现文件：`%LOCALAPPDATA%\skylight\host-70240-cextpklh.json`（219 字节，mtime 09:44:52.466）；关键字段：`url=http://127.0.0.1:56890`、`pid=70240`、`protocol=2`、`lock=C:\Users\Administrator\AppData\Local\skylight\host.lock.json`、`startedAt=1797471892464`（一次性 token 字段略）。
- `/health`：`Invoke-WebRequest http://127.0.0.1:56890/health` 返回 **HTTP 200**，正文：
  `{"ok":true,"pid":70240,"state":"running","startedAt":1797471892452,"protocol":2,"version":"0.4.0"}`

### 3.2 关窗验收（本卡核心）

- 关窗前可见窗口：`hwnd=0x1C10F22|pid=23772|class=Chrome_WidgetWin_1|visible=True|title=Skylight`（子窗口 `Chrome_RenderWidgetHostHWND:Chrome Legacy Window`）。
- 关闭操作：09:44:54.345 +08:00 对主窗口（PID 23772，`MainWindowHandle=29429538`，标题 `Skylight`）调用 `CloseMainWindow()`（等价于点窗口 ×）：
  - 返回值：**`True`**（调用耗时 3 ms）。
- 关闭时间线（以调用 `CloseMainWindow()` 前起算，100 ms 轮询，上限 15 秒）：

| 相对时间 | 事件 |
|---|---|
| t≈49 ms | `Skylight` 进程 5 个仍在（23772, 61188, 62532, 68724, 70240） |
| t=194 ms | 进程 3 个（23772, 68724, 70240；renderer 61188 与 network utility 62532 已退出） |
| t=333 ms | `Skylight` 进程数 = 0 |
| t=334 ms | 判定进程树自然退出（未触发 15 秒超时） |

- 关窗结果：
  - **退出耗时：334 ms**（进程树全部退出，轮询粒度 100 ms）；
  - **是否干净退出：是**；`EXITED_NATURALLY=True`，主进程 `HasExited=True`，**主进程退出码 = 0**；
  - **是否有错误框：无**。关窗后每 100 ms 枚举所有 Skylight 进程的可见顶层窗口及子窗口文本，未出现任何新窗口/错误对话框，未出现 `Object has been destroyed`；关闭前仅有主窗口 `Skylight`；
  - **是否强杀：否**（未执行 `Stop-Process -Force`）。
- 关窗后复查：
  - `Skylight` 进程数 = 0；`dsh-pane` 进程数 = 0；
  - `%LOCALAPPDATA%\skylight` 目录内条目数 = 0（`host-*.json` 与 `host.lock.json` 随退出清除；目录自身 mtime 更新为 09:44:54.515）；
  - DSH（`DeepSeek Harness`）：启动前 6 → 关闭后 6，PID 集合完全一致（31516,51768,63896,67220,67224,67316）；
  - Orca：启动前 7 → 关闭后 7，PID 集合完全一致（23548,53952,63144,66060,66728,68500,69656）；全程未触碰/未重启 DSH 或 Orca。（任务开始时 09:39 观察到 Orca 8 个，其中 PID 56296 在冒烟前自然退出，非本次操作导致。）
  - 冒烟后安装目录 exe / asar sha256 与构建产物一致，未变化。

### 3.3 冒烟后 `%APPDATA%\Skylight` 顶层元数据变化

冒烟前（09:44:32）与冒烟后（09:45:13）记录顶层条目元数据（名称/类型/大小/mtime，未读内容）逐行比对，变化如下：

| 条目 | 冒烟前 | 冒烟后 | 说明 |
|---|---|---|---|
| 目录自身 | mtime 08:34:12.133 | mtime 09:44:54.473 | 目录 mtime 更新 |
| `blob_storage` | mtime 08:34:10 | mtime 09:44:52 | Chromium 运行时缓存 |
| `DIPS` | 36,864 字节 / mtime 12-16 19:19:53 | 36,864 字节 / mtime 09:44:54 | 大小不变，mtime 更新 |
| `DIPS-wal` | 32,992 字节 / mtime 08:34:11 | 已不存在 | 干净退出时并入 `DIPS` |
| `Session Storage` | mtime 08:34:11 | mtime 09:44:53 | Chromium 运行时缓存 |
| `Preferences` | 57 字节 / mtime 07:10:40 | 57 字节 / mtime 09:44:54 | 大小不变，仅 mtime 更新（见下） |

- 未变化：`Local Storage`（mtime 2026-12-15 08:02:15）、`Local State`、`Network`、`Cache`、`Code Cache`、`GPUCache`、`GrShaderCache`、`ShaderCache`、`Shared Dictionary` 等其余条目大小与 mtime 均不变；`%APPDATA%\dsh-pane` 仍不存在。
- 观察项：`Preferences` 仅 mtime 更新、大小保持 57 字节不变（任务卡预期「`Preferences` 不动」在 mtime 维度未严格满足）。时间点与关窗干净退出重合，对应 `before-quit` 的 `session.defaultSession.flushStorageData()`（`shell/main.mjs:559-568`）及 Chromium 退出落盘；上一轮为强杀退出未触发该落盘。按边界未读取文件内容，未改源码，如实记录。

## 四、未验证项与边界

1. **真实 profile 首次迁移未在本机重跑**：按卡片要求不得读写/删除/改名真实 `%APPDATA%\Skylight`，且 Electron 44 不认 `APPDATA` 环境变量覆盖（已实测），无法在真实机器上安全隔离出“无新目录”的首次启动场景。首次迁移由仓库内真实 Electron 集成测试 `test/userdata-migration-electron.test.mjs`（临时 appData）覆盖；本轮只证明“安装包里的代码 = 通过测试的代码”：已安装 `app.asar` 含 `shell/userdata-migration.mjs`，其内容哈希与 `main` 源码一致；`shell/main.mjs` 与 `dda1bc9`/`1fdf809` 源码一致（含关窗修复），`client.js` 亦与源码/构建产物一致，且安装目录 exe/asar 与构建产物哈希一致。
2. **全量测试未重跑**：按卡片说明，`main` 已由评审独立跑过；本轮构建未发现源码漂移。
3. **关窗验收方式**：通过 `CloseMainWindow()`（等价点击窗口 ×）与 100 ms 轮询/窗口枚举验收，未模拟点击自绘标题栏按钮，也未覆盖渲染层 P6 确认路径；关窗后进程自然退出、退出码 0 且无任何错误窗口，可确认 `Object has been destroyed` 弹窗与退出挂起已消除。
4. **未签名**：安装包与 `Skylight.exe` 按约定保持未签名（electron-builder 跳过签名）。
5. **构建既有告警**：`package.json` 缺 `author` 字段（未改配置）；`duplicate dependency references debug@4.4.0`；`npm install` 有 13 条 audit 告警与 4 条 deprecated 告警（依赖既有状态）。
6. **`Preferences` mtime 观察项**：见 §3.3；大小不变、`Local Storage` 未动，非源码改动，未掩盖。
7. **旧目录残留**：`%LOCALAPPDATA%\io-workbench`、`%LOCALAPPDATA%\dsh-serial-log`、`%LOCALAPPDATA%\dsh-pane`、`%LOCALAPPDATA%\@localdsh-serial-log-updater` 只记录未删除；卸载注册表项无旧 `dsh-pane` 残留。

## 五、交付摘要

- 分支：`skylight-release-3`（基点 `main` = `dda1bc95a86b8babfe02ad4858d3dd5205ebdae1`）
- 相对 `main` 的改动：仅新增 `deliverables/U-Skylight安装包三次重打与替换-自测记录.md`
- 产物 sha256：
  - `dist/Skylight-0.4.0-setup.exe`：`fb1c9ed4351432ab6f0261422285f5b938918f8a267e9162105f3696524fc5c7`
  - `dist/win-unpacked/Skylight.exe`：`4d3ef8f51f40727702b0b31af1dac55d520301466b5f140773729ce519e465a5`
  - `dist/win-unpacked/resources/app.asar`：`425007493e45d4ea4fa2c48536f29e01ae50f0ba990ef2becd0c7d85ea927619`
- 已装哈希核对：已装 `Skylight.exe` = `4d3ef8f51f40727702b0b31af1dac55d520301466b5f140773729ce519e465a5`（= 构建产物）；已装 `app.asar` = `425007493e45d4ea4fa2c48536f29e01ae50f0ba990ef2becd0c7d85ea927619`（= 构建产物）；已装 asar 内 `shell/main.mjs` = `a2c6e877d86772dfda7c0d843fef43593cbf879229a55282fa0d3f850ea23192`（= 源码）。
- `/health`：HTTP 200，`ok:true`、`state:"running"`、`version:"0.4.0"`。
- 关窗验收：`CloseMainWindow()` 返回 `True`；**334 ms 进程树自然退出**；主进程退出码 0；**无错误框、无进程/发现文件残留、未强杀**。
- `client.js` 零漂移；`package-lock.json` 无 diff；`git status --short` 干净。
