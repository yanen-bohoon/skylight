# U-Skylight 稳定版打包安装记录（0.4.0 / af059f4 / 2026-12-18）

- 结论：**冻结基线核对通过；构建、asar 内容核对、本机静默覆盖安装、安装版隔离冒烟（窗口 / Host / MCP / 配置读取 / 优雅关窗）均通过；真实用户数据与 DSH/Orca 未被改动。**
- 冻结提交：`af059f405772152380c7365e3e400f03cfaa714c`（= `main`），产品代码 = `f1630e0`（产品路径 diff 为空）。
- 产物：`dist\Skylight-0.4.0-setup.exe`（125,523,173 字节）、`dist\win-unpacked\Skylight.exe`、`resources\app.asar`，
  已复制到 `D:\Skylight-backup\20261218-before-stable\new-stable\`（哈希逐一相同）。
- 旧版：应用目录 + 用户数据已完整备份到 `D:\Skylight-backup\20261218-before-stable\`；旧 Skylight 安装包未保留（如实记录）。
- 安装：`/S` 静默覆盖，**退出码 0**，25,136 ms；已安装 exe/asar 哈希 = 构建产物，版本 0.4.0。
- 冒烟：真实窗口 `Skylight`（1296×828，可见）；Host `/health` HTTP 200 且 `version=0.4.0`；
  MCP `initialize` + `tools/list` 通过（12 工具）；配置从复制 profile 正常读取（外观深色、时间戳开启、COM20/COM19 设备记录在渲染层可读）；
  `CloseMainWindow()` 后 **397 ms** 进程树自然退出、主进程退出码 **0**、无强杀；真实 `%APPDATA%\Skylight`、
  `%LOCALAPPDATA%\skylight`、`~/.dsh`（含 storages 2,587 条目）在安装与冒烟前后零改动；DSH 6 个 PID、Orca 8 个核心 PID 全程不变。
- 本记录与证据提交在 `yanen-bohoon/stable-install` 分支，**未 push、未开 PR**。

---

## 一、冻结基线与开工核对

### 1.1 冻结提交

| 项目 | 值 |
|---|---|
| 仓库 | `dsh-io-workbench`（产品名「明窗 Skylight」） |
| 工作区 | `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\stable-install` |
| 分支 | `yanen-bohoon/stable-install` |
| 冻结 HEAD | `af059f405772152380c7365e3e400f03cfaa714c` |
| `main` | `af059f405772152380c7365e3e400f03cfaa714c` |
| 版本 | `@local/skylight 0.4.0` / `productName: Skylight` / `main: shell/main.mjs` |
| `package-lock.json` | `sha256=f2450e013c2f68b3a269baa233de7ccdd56d05d662c8c02d562fdf4d5cc500ba`（全程未变） |

开工核对结果：

- `git rev-parse HEAD` = `af059f4`（= `main`）。
- `git diff f1630e0..af059f4 -- app host mcp shell client-src client.js package.json package-lock.json`：**为空（0 文件）**。
- `package.json` version = `0.4.0`，`productName=Skylight`，`build.files` 仅
  `app/**/*`、`host/**/*`、`shell/**/*`、`client.js`、`scripts/build-client.mjs`、`locale/**/*`、`icon.svg`。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git diff --exit-code client.js` 退出码 0。
- `git status --porcelain` 为空；打包配置未做任何改动。

### 1.2 工作区初始检出偏差与纠正（如实记录）

Orca 创建的 `stable-install` 工作区初始 HEAD **不是** `af059f4`，而是 `f50b2bc`（旧产品
`@local/dsh-serial-log 0.4.0` / `dsh-pane`），它是 `af059f4` 的祖先（落后 165 个提交）：

```
初始 HEAD: f50b2bcca4a0cb33cf569fd6e89e8a5bfb9a4cd6
初始 package.json: @local/dsh-serial-log 0.4.0 / productName=dsh-pane
git merge-base --is-ancestor f50b2bc af059f4 → YES
```

处理：确认工作区干净、无本地提交后，将发布分支快进到任务点名的冻结提交：

```
git merge --ff-only af059f4
→ Fast-forward；git reflog: af059f4 yanen-bohoon/stable-install@{0}: merge af059f4: Fast-forward
```

快进后重新执行全部开工核对并通过；后续所有构建、测试、打包均基于 `af059f4`。此偏差只涉及工作区
检出点，未改产品代码/测试/打包配置。证据：`evidence/stable-install-20261218/01-frozen-baseline.txt`。

---

## 二、构建与测试基线

### 2.1 环境

- Windows 10 企业版 LTSC 10.0.19044.7291（x64）
- Node `v24.15.0` / npm `11.12.1`（Windows 与 WSL 同版本）
- electron `44.12.2` / electron-builder `26.18.1`

### 2.2 依赖安装

- Windows `npm ci`（首次）：退出码 0，42.6 s，`added 357 packages, and audited 358 packages`；
  `postinstall` 的 `ensure-electron` 补齐 `node_modules\electron\dist\electron.exe` 并报告「已就绪」；
  13 条 audit 告警（12 moderate / 1 high，依赖既有状态）。`package-lock.json` 无 diff。
- 为按仓库既有稳定基线口径在 **WSL Node + Windows electron** 下跑全量测试，期间在 WSL 侧
  `npm ci` 安装 Linux 依赖跑测试，之后用 Windows `npm ci` 还原 Windows 依赖（最终 `node_modules`
  已核对：`@local/skylight`、electron 44.12.2、`dist\electron.exe` 存在）。
  还原那次的 npm 日志完整（`added 357 packages ... in 32s`），但 PowerShell 包装进程在句柄回收处挂起，
  **包装层退出码未捕获**（已停止该包装进程；npm 工作已完成并以后续构建/产物验证）。如实记录。

### 2.3 测试结果（权威口径）

仓库既有稳定基线（`deliverables/U-新一代技术架构-总报告.md`）为 WSL 工作区口径。本次按同口径执行
（WSL Node v24.15.0、Windows 安装的 electron.exe、导出 `GIT_DIR`/`GIT_WORK_TREE` 避免 worktree 指针误判）：

```
ℹ tests 1872
ℹ pass 1855
ℹ fail 7
ℹ skipped 10
ℹ duration_ms 376160.332019
```

**与已知基线逐项一致，无新增失败。** 7 条红均为已知环境基线：

| # | 文件:行 | 测试 |
|---|---|---|
| 1 | `test/ensure-electron.test.mjs:59` | 版本一致 + 二进制在 → 不调用安装，结果 ok |
| 2 | `test/ensure-electron.test.mjs:66` | dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过 |
| 3 | `test/ensure-electron.test.mjs:75` | 已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪 |
| 4 | `test/ensure-electron.test.mjs:89` | 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 |
| 5 | `test/host-composition.test.mjs:161` | composition: every registered action reaches a real dependency (no *-unavailable) |
| 6 | `test/host-composition.test.mjs` | composition: profiles, guard and log settings are real files, not placeholders |
| 7 | `test/intermittent-tools.test.mjs:95` | serial_session open forwards presence options and permits an intermittent open without portPath |

### 2.4 补充观察：Windows 原生 Node 全量测试

另跑了一轮 Windows 原生 Node 全量（同一 `node_modules`）：`1872 / 1858 过 / 8 红 / 6 跳过`。
其中 2 条与基线同名，其余 6 条为 Windows 原生测试环境/替身口径差异：

- `test/encoding.test.mjs:156`：`spawnSync git ENAMETOOLONG`（Windows 命令行长度上限，一次传 2000+ 路径；Linux 无此限制）。
- `test/host-migration.test.mjs:232`：全量同进程顺序/环境串扰；用 Windows Node 在干净进程复跑同一迁移返回
  `markerWritten=true`（只读探针）。
- `test/skylight-migration.test.mjs:611`：用例注入的 rename 按 `${legacy}/` 前缀匹配，Windows 路径用 `\`，替身未命中。
- `test/storage-root-migration.test.mjs:1196`：用例用 `chmod 0555` 制造不可写，Windows 不按 POSIX 位强制。
- `test/userdata-migration-electron.test.mjs:154`：Windows 原生启动真实 Electron 时目标 profile 的实际内容与用例
  “纯缓存空壳”假设不同（真实平台差异；WSL 口径通过）。
- `test/client.test.mjs:738`：负载下时间敏感 flake；权威口径通过。

跳过数 10 → 6 同样是平台口径（Linux 跳过命名管道/沙箱 5 + ensure-electron 子进程 1；Windows 跳过 POSIX 文件模式 1 + 真实 EACCES 1）。
**发布门槛以 2.3 的权威口径判定：无新增失败。** 上述 Windows 原生差异未据此修改任何代码；其中真实 Electron
userData 迁移的 Windows 原生行为列入「限制/未验证项」。完整日志与对账：`evidence/stable-install-20261218/03-tests/`。

---

## 三、旧版备份与回退

### 3.1 备份内容

备份根：`D:\Skylight-backup\20261218-before-stable\`

| 子目录 | 内容 | 文件数 | 字节 |
|---|---|---:|---:|
| `app\` | 旧应用目录完整副本（含 `Skylight.exe`、`resources\app.asar`、`Uninstall Skylight.exe`） | 418 | 411,543,384 |
| `userdata-roaming\` | `%APPDATA%\Skylight` 完整副本 | 82 | 15,298,862 |
| `userdata-local\` | `%LOCALAPPDATA%\skylight` 副本（源为空目录） | 0 | 0 |
| `old-installer\` | 现场找到的 `dsh-pane-0.4.0-setup.exe`（旧产品，非 Skylight 安装包） | 1 | 125,456,385 |
| `new-stable\` | 本次构建产物（安装包 + `win-unpacked`） | 421 | 537,297,318 |

- 复制后源/目标文件数与总字节完全一致；`Skylight.exe`、`resources\app.asar`、`Uninstall Skylight.exe`
  的 SHA256 源与备份逐一相同。
- 完整逐文件 SHA256 清单：`manifest-app-sha256.txt`（418 条，D: 原件 sha256 `846a7a71…`）、
  `manifest-userdata-roaming-sha256.txt`（82 条，D: 原件 sha256 `38539ff1…`）；`userdata-local` 为空（0 文件，无清单，
  事实记录于备份日志与旧状态日志）。入库证据副本按仓库 `.gitattributes`（`text eol=lf`）归一化为 LF，
  与 D: 原件逐行一致，副本自身哈希见 `04-backup/backup-location-and-hashes.txt`。

### 3.2 旧版身份（覆盖前）

| 文件 | 字节 | sha256 | VersionInfo |
|---|---:|---|---|
| `Skylight.exe` | 247,711,232 | `1ee8d49a7c50f1da4eda68134f89dad5666cd9c3065eaa662009b736e689a6e7` | FileVersion 0.4.0 / ProductVersion 0.4.0.0 / ProductName Skylight |
| `resources\app.asar` | 13,518,971 | `5590c62f1c6325ecd05eb1e0de0548800d44a93b4b8860524ffe102effed63da` | — |
| `Uninstall Skylight.exe` | 181,578 | `92d4ee94cf214b3c88a351e4f4aff2382218717a6945456e6cc35f500c33e48c` | — |

旧应用目录 mtime：2026-12-17T16:57:12.791+08:00；真实用户数据顶层：`%APPDATA%\Skylight` 20 项 / 82 文件 /
15,298,862 字节，`%LOCALAPPDATA%\skylight` 0 项。

### 3.3 旧安装包

- 已搜索 `Desktop`、`Downloads`、`%TEMP%`、仓库 `orca\workspaces\dsh-io-workbench`（含各工作区 `dist`）：
  **未找到旧 `Skylight-*-setup.exe`**；不伪造。
- 仅找到 `packaging\dist\dsh-pane-0.4.0-setup.exe`（125,456,385 字节，
  sha256 `b78f0a5bb1cf22be2a8f551cf811a8627a5b94cf622f6a85473fa28e86bc6111`），已原样复制到
  `old-installer\`，标注为非 Skylight 回退产物。
- 明确记录：**旧 NSIS 安装包未保留；回退产物为旧应用目录完整副本 + 用户数据副本。**

### 3.4 回退步骤

1. 优雅关闭 Skylight（`CloseMainWindow()`，等价点窗口 ×），确认无 Skylight/dsh-pane 进程；绝不强杀。
2. 备份目录 `app\` 完整复制回 `%LOCALAPPDATA%\Programs\Skylight`（必要时先移走新目录）。
3. 仅在用户数据受影响时，从 `userdata-roaming\` / `userdata-local\` 恢复 `%APPDATA%\Skylight` /
   `%LOCALAPPDATA%\skylight`；**绝不删除用户数据**。
4. 校验回退后 exe/asar SHA256 与 3.2 表一致，启动确认窗口与 `/health`。
5. 记录失败点与恢复结果并报告。

本次安装与冒烟未失败，**未触发回退**。

---

## 四、打包

### 4.1 命令与结果

```
npm run dist:win   (electron-builder --win nsis)
```

- 退出码 **0**，耗时 **105.8 s**（2026-12-18 14:55–14:56 +08:00）。
- 日志要点：electron-builder 26.18.1 / os=10.0.19044；原生依赖 `@serialport/bindings-cpp`、`cpu-features`
  重建完成；`packaging platform=win32 arch=x64 electron=44.12.2 appOutDir=dist\win-unpacked`；
  `updating asar integrity executable resource`；未配置签名证书，跳过签名（符合约定）；
  `building target=nsis file=dist\Skylight-0.4.0-setup.exe archs=x64 oneClick=false perMachine=false`；
  `building block map`。既有告警：`author is missed in the package.json`、`duplicate dependency references debug@4.4.0`。

### 4.2 产物大小与 SHA256

| 产物 | 字节 | sha256 |
|---|---:|---|
| `dist/Skylight-0.4.0-setup.exe` | 125,523,173 | `d6bfe1832b19e98edac486f68baed3b9f817d91b2c0f036b1e2697ad23fb561b` |
| `dist/win-unpacked/Skylight.exe` | 247,711,232 | `4387587ac3aa4124f0fadc2bbb20e6ccdda8cc583542a5e37f871dee61267438` |
| `dist/win-unpacked/resources/app.asar` | 13,793,794 | `10beacf5a2689d88271f5ff917481245ef5d1e8b720d9979f17c247d782b3a0f` |
| `dist/Skylight-0.4.0-setup.exe.blockmap` | 133,300 | `a34e1d0cfc1e98a4ca0be9f54559c4ea37957505fd4e508017666daef5cc7f07` |
| `dist/latest.yml` | 345 | `317dbf44dbe09f25c856d2494caf1d2385b2fc675fe133e8b293e505fa1e9f75` |
| `dist/win-unpacked/resources/app.asar.unpacked` | 343 文件 / 11,128,585 | （目录，含 koffi/serialport 原生件） |

- `dist\win-unpacked\Skylight.exe` VersionInfo：`FileDescription=Skylight`、`ProductName=Skylight`、
  `FileVersion=0.4.0`、`ProductVersion=0.4.0.0`、`InternalName=Skylight`、`CompanyName=GitHub, Inc.`、
  `LegalCopyright=Copyright © 2026 Skylight`。

### 4.3 asar 内容核对

- 条目数 **955**；顶层条目仅 `app/`、`host/`、`shell/`、`client.js`、`locale/`、`icon.svg`、`scripts/build-client.mjs`、
  `package.json`、`node_modules/`。
- asar 内 `package.json`：`name=@local/skylight`、`version=0.4.0`、`productName=Skylight`、`main=shell/main.mjs`；
  devDependencies 已剔除、scripts 已裁剪（electron-builder 产物形态）。
- 关键文件与 `af059f4` 源码逐字节一致：

| asar 内文件 | 字节 | sha256（asar = 工作区 = `af059f4` blob） |
|---|---:|---|
| `shell/main.mjs` | 62,132 | `03603fa85a8116c1a070ed159230303596ff242fdbda06c7c1754abfba0fd76b` |
| `shell/frame-flow.js` | 8,533 | `e2921698afc12a681f51b54a54956d1e8631cd786900f20d0109c84b12d98c28` |
| `app/main.mjs` | 38,970 | `67cd9482bad234b92da10553014cb86325c6c05fe84d985910add48031510508` |
| `client.js` | 1,365,434 | `5dbeba5d73755141c4c94b223a8325f4254e2b6200e3c6055df0b93092a8b309` |

- 禁止内容核对：**无** `deliverables/`、**无**仓库 `test/`、**无** `docs/`、**无** `scripts/runtime-*`、**无** GPU
  诊断/验证脚本、**无**证据/临时文件；`scripts/` 仅 `build-client.mjs`。唯一 `test` 命中为上游依赖
  `node_modules/cpu-features/deps/cpu_features/test/` 下 4 个文件（上游自带，非本项目测试）。
- 完整清单与机器可读结果：`02-build/asar-entries.txt`、`02-build/asar-check.json`（verdict=CLEAN）。

### 4.4 构建产物备份

`dist\` 已完整复制到 `D:\Skylight-backup\20261218-before-stable\new-stable\`
（421 文件 / 537,297,318 字节）；`Skylight-0.4.0-setup.exe`、`win-unpacked\Skylight.exe`、
`win-unpacked\resources\app.asar` 复制后 SHA256 与构建产物逐一相同。

---

## 五、安装

### 5.1 安装前检查

- Skylight / dsh-pane / dsh-serial-log 进程：**无**。
- 串口/烧录/SSH 相关进程（esptool/avrdude/st-flash/stlink/putty/plink/ssh.exe）：**无**；无进行中的烧录/串口/SSH 会话。
- DSH PID：`31516,51768,63896,67220,67224,67316`；Orca 核心 PID：
  `672,2264,20100,30524,45488,54788,63080,68556`。
- 备份存在性：`app\Skylight.exe`、`app\resources\app.asar`、`manifest-app-sha256.txt`、`userdata-roaming\`、
  `new-stable\Skylight-0.4.0-setup.exe` 均存在。

### 5.2 静默覆盖安装

```
Start-Process 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\stable-install\dist\Skylight-0.4.0-setup.exe' -ArgumentList '/S' -Wait -PassThru
```

- 退出码 **0**，耗时 **25,136 ms**（2026-12-18T14:58:09.755 → 14:58:34.891 +08:00）。

### 5.3 安装后核对

| 项目 | 结果 |
|---|---|
| `%LOCALAPPDATA%\Programs\Skylight\Skylight.exe` | 247,711,232 字节 / `4387587a…67438`，**= 构建产物** |
| `resources\app.asar` | 13,793,794 字节 / `10beacf5…b3a0f`，**= 构建产物** |
| `VersionInfo` | FileVersion 0.4.0 / ProductVersion 0.4.0.0 / ProductName Skylight |
| `Uninstall Skylight.exe` | 181,578 字节 / `92d4ee94…3e48c`（与旧版相同） |
| 桌面快捷方式 | `C:\Users\Administrator\Desktop\Skylight.lnk` → 目标 `…\Programs\Skylight\Skylight.exe`，工作目录 `…\Programs\Skylight`，图标 `…\Skylight.exe,0` |
| 开始菜单快捷方式 | `…\Start Menu\Programs\Skylight.lnk`，同上目标/工作目录/图标 |
| `dsh-pane` 快捷方式 | 桌面与开始菜单均**不存在** |
| 卸载注册表项 | 仅 `HKCU\…\Uninstall\44e2f3b8-26e9-5190-8ef7-f4d54d85aff0`：`DisplayName=Skylight 0.4.0`、`DisplayVersion=0.4.0`、`UninstallString="…\Uninstall Skylight.exe" /currentuser` |
| 旧应用目录备份 | 仍存在（`app\` 418 文件 / 411,543,384 字节） |
| 真实 `%APPDATA%\Skylight` | 顶层元数据安装前后逐行 diff = **0** |
| 真实 `%LOCALAPPDATA%\skylight` | 顶层元数据安装前后 diff = **0** |
| 真实 `~/.dsh` 顶层 | 安装前后 diff = **0** |
| 安装后 Skylight/dsh-pane 进程 | 0；DSH/Orca PID 与安装前完全一致 |

证据：`05-install/install.txt`。

---

## 六、安装版冒烟（隔离，不碰真实数据）

### 6.1 隔离方式

- `--user-data-dir=C:\Users\Administrator\AppData\Local\Temp\skylight-release-20261218\smoke\electron-userdata`
  —— 内容为真实 `%APPDATA%\Skylight` 的完整副本（82 文件 / 15,298,862 字节）；
- `SKYLIGHT_HOME=…\smoke\home`（Host 存储根与发现目录 `<SKYLIGHT_HOME>\skylight`）；
- `HOME` / `USERPROFILE=…\smoke\userprofile`（预建 `AppData\Roaming`、`AppData\Local`）；
- `TEMP` / `TMP=…\smoke\temp`；
- 不设任何 `DSH_*`（启动前显式清除并从日志确认 `DSH_*=unset`）；真实 `%APPDATA%` / `%LOCALAPPDATA%` 环境变量保持原值。
- 启动路径（精确）：`C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`，
  参数 `--user-data-dir=<临时副本> --remote-debugging-port=0`（仅用于读取渲染层证据，不参与产品逻辑）。

### 6.2 窗口与进程

- 启动：15:01:09.137 +08:00，主进程 PID **54612**；窗口等待 **2,457 ms**。
- 主窗口：HWND 6,889,178，标题 **Skylight**，可见 `True`，类名 `Chrome_WidgetWin_1`，
  矩形 (312,110)–(1608,938)，**1296×828**。
- 进程树 5 个（全部 `FROM-INSTALL=True`，路径均为安装目录 exe）：
  - 54612 主进程；
  - 13272 Host（`…\resources\app.asar\app\main.mjs --shell=never`，PPID 54612）；
  - 44540 renderer、11120 gpu、62536 network。
- 页内视口 1280×820；`document.title=Skylight`；`readyState=complete`；
  URL `file:///C:/Users/Administrator/AppData/Local/Programs/Skylight/resources/app.asar/shell/window.html`。

### 6.3 Host 发现与 `/health`

- 发现文件：`…\smoke\home\skylight\host-13272-46mzdyrc.json`（protocol=2，pid=13272，url=`http://127.0.0.1:58029`，
  startedAt=1797577272381；root token 一次性运行时值，已脱敏不落证据）。
- `GET /health` → **HTTP 200**：
  `{"ok":true,"pid":13272,"state":"running","startedAt":1797577272366,"protocol":2,"version":"0.4.0"}`。

### 6.4 MCP

- 端点：`POST http://127.0.0.1:58029/mcp?token=<redacted>`。
- `initialize` → HTTP 200，`protocolVersion=2025-06-18`，`serverInfo={name:"skylight",version:"0.3.0"}`。
- `tools/list` → HTTP 200，**12 个工具**：`serial_status, serial_list, serial_open, serial_write, serial_read,
  serial_close, ssh_open, ssh_exec, ssh_close, serial_flash, serial_wait, serial_raw_read`。
- 未调用任何 `tools/call`，未打开串口/SSH，未触碰真实设备。
- 证据：`06-smoke/mcp-summary.txt`、`mcp-initialize-response.json`、`mcp-tools-list-response.json`。

### 6.5 现有功能与配置读取（从复制 profile）

- 渲染层（CDP，页面加载完成后）：
  - `appearance="dark"`，`body` 带 `data-ds-dark-theme`；
  - `settings={"defaultBaudRate":115200,"maxLines":100000,"maxBytes":33554432,"autoReconnect":true,
    "defaultRawMode":false,"showTimestamps":true,"showLevel":false,"sendMode":"composer",
    "lastPortStableId":"USB\\VID_303A&PID_1001&MI_00\\7&2A87C208&0&0000","lastBaudRate":115200}`；
  - 设备记录 2 条：**COM20、COM19**；会话历史 17 条；localStorage 键含 `io-workbench.shell.appearance`、
    `dsh.serial-log.settings.v1`、`dsh.serial-log.devices.v1`、`dsh.serial-log.session-history.v1` 等。
- 界面可见证据：设置面板截图（`06-smoke/smoke-window-settings.png`）显示 **「深色」被选中**、
  **「时间戳」勾选**、最大日志行数 100000、最大日志字节数 33554432 —— 与复制 profile 的存储值一致，
  证明配置从复制 profile 正常读取并进入界面。
- 主窗口截图：`06-smoke/smoke-window-main.png`（深色界面正常加载，无白屏/错误页）。
- 说明：截图侧栏的品牌字标为 **`DSH PANE`**，这是 `af059f4` 冻结源码里的既定实现
  （`shell/window.html:877-878`），不是旧产品；窗口标题/产品元数据/安装包均为 `Skylight`。

### 6.6 优雅关窗

- 对主进程 PID 54612 的主窗口调用 `CloseMainWindow()`（等价点窗口 ×）：返回 **True**。
- 关窗时间线（100 ms 轮询）：`t=25 ms 进程 5 → t=397 ms 进程 0`；**397 ms 进程树自然退出**。
- 主进程 `HasExited=True`，**退出码 0**；未使用 `Stop-Process -Force` / `taskkill /F`；
  关窗期间未观察到新窗口/错误对话框标题（可见窗口标题记录为空）。
- 关窗后：Skylight 进程 0；发现目录条目 **0**（host 发现文件与锁随退出清除）；
  安装目录 exe/asar SHA256 与构建产物一致。
- 复跑（第二轮 UI 证据）：`CloseMainWindow()` 返回 True，**307 ms** 自然退出、退出码 **0**，结果一致。

### 6.7 真实数据与进程核对

| 项目 | 安装前 → 冒烟后 |
|---|---|
| `%APPDATA%\Skylight` 顶层（名称/类型/大小/mtime） | diff **0**（20 项 / 82 文件） |
| `%LOCALAPPDATA%\skylight` 顶层 | diff **0**（0 项） |
| `~/.dsh` 顶层 | diff **0**（23 项） |
| `~/.dsh/storages` 全量 2,587 条目（相对路径/类型/大小/mtime） | 三个时点 manifest sha256 完全相同（入库 LF 归一化副本）：`2fa75a2e…245a8`，diff **0** |
| DSH PID | `31516,51768,63896,67220,67224,67316` 全程一致 |
| Orca 核心 PID | `672,2264,20100,30524,45488,54788,63080,68556` 全程一致 |

- 冒烟使用临时 profile 副本；临时 profile 目录出现 `Preferences`、`Local State`、`Local Storage` 等运行态文件，
  证明 `--user-data-dir` 生效；临时 profile 内无 `.dsh`；真实用户目录零写入。
- 全程未触碰真实串口/SSH/设备/凭据，未做烧录；ST 板未接。

---

## 七、精确启动路径与安装形态

- 安装版可执行文件：`C:\Users\Administrator\AppData\Local\Programs\Skylight\Skylight.exe`
- 桌面快捷方式：`C:\Users\Administrator\Desktop\Skylight.lnk` → 上述路径，工作目录 `…\Programs\Skylight`，图标 `…\Skylight.exe,0`
- 开始菜单：`C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Skylight.lnk`
- 默认用户数据：`%APPDATA%\Skylight`（本次未以真实 profile 启动）；Host 存储根默认 `%LOCALAPPDATA%\skylight`
- 卸载：`C:\Users\Administrator\AppData\Local\Programs\Skylight\Uninstall Skylight.exe`（注册表仅 Skylight 一项）

---

## 八、限制与未验证项

1. **真实 userData / 存储根迁移未执行**：按任务卡要求，冒烟通过临时 `--user-data-dir` / `SKYLIGHT_HOME` /
   `HOME` / `USERPROFILE` / `TEMP` 隔离，未在真实 `%APPDATA%\Skylight` 或 `~/.dsh` 上触发首次迁移；
   真实目录保持零改动（已逐行/逐文件核对）。该迁移路径本次**未在本机验证**，仅由仓库测试覆盖
   （权威口径 7 红之外无新增；Windows 原生补充轮中 `userdata-migration-electron` 有一条平台差异，见 §2.4）。
2. **未用真实 profile 启动**：验证「安装器不改真实 `%APPDATA%\Skylight`」用的是安装前后顶层元数据逐行一致，
   以及冒烟使用副本；真实 profile 下的 Chromium 运行态写入未观察（也未发生）。
3. **未做真实设备/串口/SSH/烧录验证**：ST 板暂不可接；未打开任何真实串口或 SSH，未调用 `tools/call`、
   未烧录。串口/SSH 功能仅由仓库测试与 MCP 工具面握手覆盖，**未在安装版上做真实设备验证**。
4. **未签名**：无代码签名证书，electron-builder 跳过签名（符合约定）。
5. **Windows 原生全量测试的 6 条平台差异**（§2.4）：属测试环境/替身口径；其中真实 Electron userData
   迁移的 Windows 原生行为与 WSL 口径不同，已作为风险项列出，未据此修改产品代码。
6. **旧 Skylight 安装包未保留**：回退依赖 `app\` + `userdata-*\` 副本（见 §3.3）。
7. **工作区初始检出点偏差**：Orca 工作区初始为 `f50b2bc`（旧 dsh-pane），已快进到冻结提交 `af059f4`；
   详见 §1.2 与证据 `01-frozen-baseline.txt`。
8. **依赖还原轮次的包装退出码缺失**：第二次 Windows `npm ci` 的 PowerShell 包装进程句柄挂起，npm 工作已完成
   （日志完整、`electron.exe` 与 `@local/skylight` 状态正确、后续构建成功），包装层退出码未捕获（§2.2）。
9. **截图中的 `DSH PANE` 字标**：冻结源码既定实现（`shell/window.html:877-878`），非旧产品遗留；
   产品身份以窗口标题、`package.json`、安装包与 VersionInfo 为准（Skylight 0.4.0）。

---

## 九、交付物与证据索引

- 记录：`deliverables/U-Skylight稳定版打包安装记录.md`（本文件）
- 证据：`deliverables/evidence/stable-install-20261218/`
  - `01-frozen-baseline.txt`：冻结提交、产品 diff、源码哈希、工作区初始偏差与快进记录
  - `02-build/`：两次 Windows `npm ci` 日志、`npm run dist:win` 日志、产物哈希、asar 清单与机器可读核对
  - `03-tests/`：权威口径（1872/1855/7/10）全量日志与红名单、Windows 原生补充轮日志与归因
  - `04-backup/`：备份日志、旧状态与安装包搜索、逐文件 SHA256 清单
  - `05-install/`：静默安装日志与安装前后核对
  - `06-smoke/`：冒烟日志、CDP 渲染层证据、MCP 握手响应、窗口/设置面板截图、UI 配置读取复跑
  - `07-realdata/`：真实用户数据/`~/.dsh` 安装与冒烟前后清单（逐行 diff=0）
  - `08-processes/pid-sets.txt`：DSH/Orca PID 集合与进程/文件系统快照
- 备份与产物（D:，绝对路径）：
  - 旧应用：`D:\Skylight-backup\20261218-before-stable\app\`
  - 旧用户数据：`D:\Skylight-backup\20261218-before-stable\userdata-roaming\`、`…\userdata-local\`
  - 旧安装器（非 Skylight）：`D:\Skylight-backup\20261218-before-stable\old-installer\dsh-pane-0.4.0-setup.exe`
  - 本次产物：`D:\Skylight-backup\20261218-before-stable\new-stable\`（含 `Skylight-0.4.0-setup.exe`、
    `win-unpacked\`、哈希与构建产物相同）
- 安装包未提交入库（`dist/` 被 `.gitignore` 忽略；入库仅记录与证据）。
- 分支：`yanen-bohoon/stable-install`；中文提交；**未 push、未开 PR**。
