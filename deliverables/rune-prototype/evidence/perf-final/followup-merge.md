# 专家意见跟进（三）：合并候选入口核对、9 条既有失败复核与 P2 措辞修正

- 日期：2026-12-23（本地时间）
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`，分支 `rune-recon`
- 开工 HEAD：`c40971e`（`界面修正与会话编辑正式包重建与安装（sourceHead 65a8c1d）`；`git status --short` 为空）
- 范围：仅核对 + Markdown 文档措辞修正 + 本报告；**未改产品代码/测试/脚本/配置**，未 push、未合 main、未动其它分支/工作区、未截图。
- 说明：本单未启动任何真实窗口（避免打断用户工作）；安装版运行事实复用既有 `package-install.md` 与当前用户已打开实例的只读进程树核对（见 §1）。

---

## 1. 合并候选正常入口核对（直接启动 Rune、无旧前端回退）

### 1.1 源码/打包链路逐段证据

| 环节 | 事实 | 文件:行号 |
|---|---|---|
| 仓库入口字段 | `main` 指向 `app/main.mjs`（不再是 `shell/main.mjs`）；`start` 改为 `cargo run` 启动 Rune；`package:win` 调 B7 打包脚本；`postinstall` 仅开发仓库校验 Electron | `package.json:5,21-23` |
| 仓库发布文件白名单 | `files` 只含 `app`/`host`/`mcp`/`scripts/serial-cli.mjs`/`locale/*.json`/`docs`/`icon.svg`，不含 `shell` | `package.json:29-37` |
| 正式包打包脚本：exe | `cargo build --release` 产物复制为 `payload\明窗.exe` | `deliverables/rune-prototype/scripts/b7-build-release.ps1:52-53,65` |
| 正式包打包脚本：JS 目录 | 只复制 `app`/`host`/`mcp` 到 payload（**不复制 `shell/`**），另加 `scripts/serial-cli.mjs` 与图标 | `b7-build-release.ps1:66-75` |
| 正式包打包脚本：运行时 | 复制随包 `runtime\node.exe` 与 `LICENSE`，校验固定 SHA-256 | `b7-build-release.ps1:77-88` |
| 正式包打包脚本：生产依赖 | `npm ci --omit=dev`；移除 `postinstall`（避免为已退役壳安装 Electron）；显式断言 `node_modules` 不含 `electron`/`electron-builder` | `b7-build-release.ps1:90-116` |
| 正式包打包脚本：payload package.json | 写入 `main = 'app/main.mjs'`，不含 `electron` 依赖 | `b7-build-release.ps1:121-132` |
| 正式包打包脚本：VERSION/包级脚本 | 写 `VERSION`（含 `sourceHead`）；`install.ps1`/`uninstall.ps1`/`rollback.ps1` 放在包根，不在 payload 内 | `b7-build-release.ps1:134-153` |
| 安装脚本：复制与快捷方式 | 复制整个 payload 到安装目录；桌面/开始菜单快捷方式 `TargetPath = <安装目录>\明窗.exe`、`WorkingDirectory = <安装目录>`、`IconLocation = <安装目录>\icon\icon.ico,0` | `deliverables/rune-prototype/scripts/b7-package/install.ps1:55-56,65-77` |
| Rune 正常入口模式 | 无 `--scene`、无 `SKYLIGHT_SOURCE=host|fixture`、无 `SKYLIGHT_PERF_FEED` 时 `host_mode=true`（生产入口即 Host 模式） | `deliverables/rune-prototype/app/src/main.rs:798-809` |
| Rune 启动 Host（release） | release 构建只认 `<安装目录>\runtime\node.exe` 与 `<安装目录>\app\main.mjs`，缺失即报错（fail-closed，不查 PATH、不回退开发机 Node）；参数固定 `app\main.mjs --shell=never`，`cwd=<安装目录>` | `deliverables/rune-prototype/app/src/host_runtime.rs:32-39,51-80` |
| Rune 启动 Host（debug） | `cfg!(debug_assertions)` 时用系统 Node + 仓库 `app/main.mjs --shell=never`，仅开发构建；不进入正式分发 | `host_runtime.rs:7-10,83-98` |
| Rune 实际 spawn | `Command::new(runtime.program).args(runtime.args).current_dir(runtime.cwd)` + `CREATE_NO_WINDOW` | `deliverables/rune-prototype/app/src/host_lifecycle.rs:422-446` |
| Host 的 `--shell` 语义 | 只接受 `never|auto`，缺省 `auto`；`never` 时 `windowShow = null`（不创建起窗能力，不会 spawn 壳）；仅 `auto` 且未设 `IO_WORKBENCH_SHELL_SPAWN=never` 才创建 | `app/main.mjs:1128-1138,1178,655-668` |
| Host 拉起壳（产品布局） | 仅当 `app/` 兄弟目录存在 `明窗.exe`（`PRODUCT_SHELL_EXECUTABLE`）时走产品分支：直接 spawn `明窗.exe`，参数 `[]`，`windowsHide:true`，不经过 Electron | `app/main.mjs:415-429,454-482` |
| Host 拉起壳（开发仓库回退） | `productShellExecutable` 找不到 `../明窗.exe` 时返回空串，回退 `resolveShellExecutable()`（`import('electron')`）并 spawn `electron shell/main.mjs --shell=auto`；`SHELL_ENTRY` 指向仓库 `shell/main.mjs` | `app/main.mjs:409-413,422-429,440-448,460-475` |
| 开发壳拉 Host | `buildHostSpawn` 固定传 `--shell=never|auto`；`acquireInstance` 默认 `shellMode='auto'`（仅开发/CLI 路径） | `app/lock.mjs:242-269,390-405,454` |

### 1.2 安装包事实（当前实际安装状态）

- 安装目录：`C:\Users\Administrator\AppData\Local\Programs\Skylight`
- 顶层内容：`app`、`host`、`icon`、`install-manifest.json`、`mcp`、`node_modules`、`package.json`、`runtime`、`scripts`、`VERSION`、`明窗.exe`。
- **无 `shell/` 目录**（仅 `host/terminal-shell-integration.js` 为 Host 内终端集成文件，与旧 Electron 壳无关）；`node_modules` 中**无 `electron`**（也无 `electron-builder`）。
- 安装目录 `app/`、`host/`、`mcp/` 与仓库 HEAD `c40971e` 逐目录 `diff -r` 均为空；`package.json` 内 `main=app/main.mjs`。
- `VERSION`：
  - `product=Skylight`、`version=0.4.0`、`sourceHead=65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`、`sourceDirty=False`、`builtAt=2026-12-23T10:33:55.0345557+08:00`、`nodeVersion=v24.15.0`。
  - 注：任务说明写的是上一版 `sourceHead=8513788`，但当前安装包已被 `c40971e`（“正式包重建与安装（sourceHead 65a8c1d）”）覆盖为 `65a8c1d`；`install-manifest.json` 记录 `installedAt=2026-12-23T10:34:51.8008772+08:00`、`files=1045`、`sourcePackage=D:\rune-b7-release\明窗 0.4.0 正式包`，与 `package-install-2.md` 一致。上一版 `8513788`（`明窗.exe` SHA-256 `cb24824d…1181`）保存在备份目录 `Skylight.rune-backup-20261223-103449`，其入口核对事实见 `package-install.md`。
- `明窗.exe` SHA-256：`bb3fa9d590a789e71e8924d5e1aa5d2bb0040eb1473b0f21b10a8dbf8b429d69`（与 `package-install-2.md` 记录及包内 exe 一致）。
- 快捷方式（WScript.Shell 读取）：
  - `%APPDATA%\Microsoft\Windows\Start Menu\Programs\明窗.lnk` → `TargetPath=C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe`，`WorkingDirectory=C:\Users\Administrator\AppData\Local\Programs\Skylight`，`IconLocation=C:\Users\Administrator\AppData\Local\Programs\Skylight\icon\icon.ico,0`，`Description=Skylight`。
  - `%USERPROFILE%\Desktop\明窗.lnk` → 同上。
  - 公共桌面无 `明窗.lnk`（`MISSING`）。
- 当前进程树（只读观测，**非本单启动**，未触碰）：用户已手动打开一个实例——`明窗.exe` PID 38060（创建于 2026-12-23 10:37:24）→ 子进程 `"C:\Users\Administrator\AppData\Local\Programs\Skylight\runtime\node.exe" C:\Users\Administrator\AppData\Local\Programs\Skylight\app\main.mjs --shell=never`（PID 12092，创建于 10:37:26）；发现文件 `%LOCALAPPDATA%\skylight\host-12092-sxmustqp.json` 存在。未见任何 `electron.exe` 或 `shell\main.mjs` 进程。该进程树与 §1.1 正常入口链路一致（快捷方式 → `明窗.exe` → 随包 Node 启动 Host `--shell=never`）。
- 未重复启动窗口验证：`package-install.md` 已对同一入口链路（上一版 8513788）记录隔离启动、Host 命令行为 `runtime\node.exe app\main.mjs --shell=never`、无 electron/`shell\main.mjs` 进程、`/health` 版本 0.4.0、关窗后 Host 退出；当前 65a8c1d 安装包为同一代码路径，且用户当前实例已直接印证。

### 1.3 结论与回退条件说明

- **结论：正式安装包正常入口直接启动 Rune，不存在旧 Electron 前端回退或双轨。**
  - 快捷方式只指向 `明窗.exe`；`明窗.exe`（release）只按安装目录启动 `runtime\node.exe app\main.mjs --shell=never`；Host 在 `--shell=never` 下不创建起窗能力、不 spawn 壳。
  - 安装包内既无 `shell/`、也无 `electron` 依赖；打包脚本显式拒绝把 `electron`/`electron-builder` 装入 payload。
- **开发仓库布局下仍存在的 Electron 回退路径（仅开发布局，不影响安装包）**：
  1. 触发条件：在开发仓库中运行 `node app/main.mjs`（不带 `--shell`，缺省 `auto`），或由代理/CLI 以 `--shell=auto` 拉起 Host，且 `app/` 的兄弟目录不存在 `明窗.exe`（即非产品布局）；同时仓库 `devDependencies` 已安装 `electron`。
  2. 行为：`productShellExecutable()` 返回空 → `spawnShellProcess()` 走 `resolveShellExecutable()` 动态 `import('electron')` → spawn `electron shell/main.mjs --shell=auto`。
  3. 影响范围：仅在开发仓库布局；正式安装包同时满足“存在安装根 `明窗.exe`”且“无 `electron` 模块”，该分支不可达。`npm start` 现已改为 `cargo run` 启动 Rune，正常开发启动不经过该回退；`IO_WORKBENCH_SHELL_SPAWN=never` 可在自动化测试中关闭 `--shell=auto` 自动起窗。
- **测试/夹具路径说明（非旧前端回退）**：`app/src/main.rs:798-809` 仍保留 `--scene`、`SKYLIGHT_SOURCE=host|fixture`、`SKYLIGHT_PERF_FEED` 用于视觉/性能/定向测试；正常快捷方式不传这些参数/环境变量，默认即生产 Host 模式；`SKYLIGHT_SOURCE=host` 为旧隔离只读测试路径（注释见 `main.rs:464,803-804`）。

---

## 2. 9 个既有失败仍同因核对

### 2.1 全量 `npm test`

- 命令：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`，`package.json:14`），在 HEAD `c40971e` 执行。
- 结果：**exit 1**；**tests 2072 / pass 2053 / fail 9 / skipped 10 / cancelled 0 / todo 0**，duration `380225.8ms`。
- 与既有基线（`7d6b338`/`8513788` 复核记录：2056 / 2037 / 9 / 10）对比：总数与通过各 **+16**（为 `527168d` 之后新增/迁移测试：`host-instance`、`project-registry`、`project-shell-mcp`、`serial-configure`、`serial-session` 等；新增测试全部通过），失败数仍 **9**、跳过仍 **10**，**无新增红**。
- 原始日志仅存临时目录 `D:\rune-followup-merge\npm-test.log`（未入库，取证后删除）。

### 2.2 9 条失败逐条核对（与 `evidence/perf-p0/before/baseline-failing-tests.txt` 同名同因）

| # | 测试文件 / 用例 | 错误摘要 | 同因判定 |
|---|---|---|---|
| 1 | `test/ensure-electron.test.mjs:59` 版本一致 + 二进制在 → 不调用安装，结果 ok | 实际调用 `npm.cmd install --no-save --ignore-scripts electron@44.12.2`（期望 `[]`） | 同因：当前 WSL/Linux 环境无 `electron` 可执行文件/模块，ensure-electron 进入重装分支；基线同名同错 |
| 2 | `test/ensure-electron.test.mjs:66` dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过 | 实际命令为 `npm.cmd`，期望匹配 `/node(\.exe)?$/`；同样是环境缺少已装 Electron 触发重装 | 同因：环境/既有问题 |
| 3 | `test/ensure-electron.test.mjs:75` 已装 45.7.0 / 固定 44.12.2 → npm install … | `result.ok` 实际 `false`（期望 `true`）；mock 环境与 Linux 下 `npmOf` 行为差异 | 同因：环境/既有问题 |
| 4 | `test/ensure-electron.test.mjs:89` 重装后版本仍不对 → 结果失败，原因含实际版本与固定版本 | 实际文案 `已装版本 (缺失) ≠ 固定 44.12.2`，未含期望的 `45.7.0` | 同因：环境/既有问题 |
| 5 | `test/host-composition.test.mjs:161` composition: every registered action reaches a real dependency (no *-unavailable) | `assert.equal(false, true)`（`host.window.show`/`host.shutdown` 之外某动作在无设备/Linux 环境未达真实依赖或组合根返回不符合预期；与基线相同） | 同因：环境/既有问题 |
| 6 | `test/host-composition.test.mjs:305` composition: profiles, guard and log settings are real files, not placeholders | `{"code":"port/list-failed","message":"spawn udevadm ENOENT"}`（Linux 环境无 `udevadm`） | 同因：环境依赖缺失 |
| 7 | `test/host-isolation.test.mjs:240` createMainHost: 隔离实例照常拿锁，但跳过存储根/launcher 迁移 | 实际管道路径 `/tmp/skylight.2cb5ab01d4c3.p4.sock`，期望正则 `/\.p4$/`（Windows 命名管道后缀假设在 Linux 不成立） | 同因：平台差异 |
| 8 | `test/intermittent-tools.test.mjs:95` serial_session open forwards presence options and permits an intermittent open without portPath | 实际参数多出 `agent:'dsh'` 与 `scope:{dshSessionId:null,level:'project',projectKey:'uncategorized'}`（测试期望未更新） | 同因：既有期望滞后 |
| 9 | `test/manifest.test.mjs:98` icon.svg is a small, well-formed SVG asset | 实际 `viewBox="0 0 256 256"`，期望 `/viewBox="0 0 36 36"/`（图标已改为 256 尺寸，测试未同步） | 同因：既有期望滞后 |

- 结论：9 条失败与 `baseline-failing-tests.txt`（以及 `main-527168d-failing-tests.txt` 中同名单项）**同名同因**，均为环境（WSL/Linux 无 Electron、无 `udevadm`、管道后缀）/既有测试期望滞后；与本轮 P2/P1/P0 性能改动无关（本轮相关代码 `deliverables/rune-prototype/app/src/*`、Host P0/P1 与 Rune 界面修正提交均未触及这些失败点）。
- 另注：本轮工作期间存在用户已打开的 `明窗.exe`/Host（见 §1.2），未杀、未触碰；全量 `npm test` 未出现由此引入的额外失败或命名管道冲突。

### 2.3 守卫

- 命令：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`
- 结果：**exit 0；tests 37 / pass 37 / fail 0 / skipped 0**，duration `81503.0ms`。与预期 37/37 一致。

---

## 3. P2 措辞修正清单（仅 Markdown，不改数据/结论/历史数值）

修正目标：把 P2 表述为「主副栏共用行渲染管线/共享行渲染」，并明确**非功能对等**（副栏仍限 120 行、滚轮 no-op、SSH 占位）。历史复核文档 `REVIEW-*.md` 未改；前向文档中所有 `主副栏统一增量渲染`/`主副栏统一行内容`/`统一行管线` 等误导性表述已修正。

| 文件 | 修改前 | 修改后 |
|---|---|---|
| `deliverables/rune-prototype/README.md:70` | `P2 性能改造：主副栏统一行内容/行缓存/虚拟行与旧行路径删除…` | `P2 性能改造：主副栏共用行渲染管线/共享行渲染（非功能对等：副栏仍限 120 行、滚轮 no-op、SSH 占位）与旧行路径删除…` |
| `deliverables/rune-prototype/app/README.md:242` | `## P2 性能改造（2026-12-22）：主副栏统一增量渲染` | `## P2 性能改造（2026-12-22）：主副栏共用行渲染管线（共享行渲染；非功能对等）` |
| `deliverables/rune-prototype/app/README.md:244`（新增口径行） | （无） | `- 口径：主副栏只共用行渲染管线/行缓存（共享行渲染），**不是主副栏功能对等**：副栏仍限最新 ≤120 行、滚轮 no-op、SSH 副栏仍为占位「SSH 终端」。` |
| `deliverables/rune-prototype/app/README.md:245` | `- 统一行管线（rows.rs + display.rs::log_row_el）：…` | `- 共用行渲染管线（rows.rs + display.rs::log_row_el）：…` |
| `deliverables/rune-prototype/app/README.md:214,216` | `P2 主/副栏统一行入口…`、`P2 统一行管线…` | `P2 主/副栏共用行入口…`、`P2 共用行渲染管线…` |
| `deliverables/rune-prototype/evidence/perf-p2/README.md:1` | `# P2 性能改造证据：主副栏统一增量渲染（Rune 侧，含 A1 返工）` | `# P2 性能改造证据：主副栏共用行渲染管线/共享行渲染（非功能对等：副栏仍限 120 行、滚轮 no-op、SSH 占位；Rune 侧，含 A1 返工）` |
| `deliverables/rune-prototype/evidence/perf-p2/README.md:10`（新增口径行） | （无） | `- 口径：本 P2 只是主副栏共用行渲染管线/共享行渲染（共用 RowCache 与行入口），**不是主副栏功能对等**：副栏仍限最新 ≤120 行、滚轮 no-op、SSH 副栏仍为占位「SSH 终端」。` |
| `deliverables/rune-prototype/evidence/perf-p2/README.md:11,20,30-31` | `新增 rows.rs 统一行管线…`、`### 1.1 统一行内容与行缓存…`、`### 1.2 主日志/副栏统一行入口…`、`- 统一入口 log_row_el…` | 分别改为 `新增 rows.rs 共用行渲染管线…`、`### 1.1 共享行内容与行缓存…`、`### 1.2 主日志/副栏共用行入口…`、`- 共用入口 log_row_el…` |
| `deliverables/rune-prototype/evidence/perf-final/README.md:140` | `③ Rune P2：主副栏统一增量渲染（Rc/统一 memo/虚拟行/行缓存；保留副栏 120 行/SSH 占位；…）` | `③ Rune P2：主副栏共用行渲染管线/共享行渲染（非功能对等：副栏仍限 120 行、滚轮 no-op、SSH 占位；Rc/共用 memo/虚拟行/行缓存；…）` |
| `deliverables/rune-prototype/evidence/perf-final/README.md:65,145` | `统一 RowCache`、`统一行入口`、`P2 统一 RowCache/…` | `共用 RowCache`、`共用行入口`、`P2 共用 RowCache/…` |
| `deliverables/rune-prototype/evidence/perf-final/README.md:205`（索引行） | （无） | 新增 `专家意见跟进（三）：[followup-merge.md](followup-merge.md)（合并候选正常入口直接启动 Rune/无旧前端回退核对、9 条既有 npm test 失败同因复核、P2 措辞修正）。` |

- 其他 grep 命中核对：`deliverables/rune-prototype/` 下 `主副栏统一`/`统一增量渲染` 已 0 命中（除上述修正后含“非功能对等”的说明）；`REVIEW-*.md` 属历史记录未改；`perf-p2` 的数值/前后对比/结论/历史提交 SHA 均未改动。

---

## 4. 未验/发现

1. **安装包版本与任务说明不一致**：任务书写“已安装正式包 VERSION sourceHead=8513788”，实际安装目录已是 `65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`（`明窗.exe` SHA-256 `bb3fa9d5…`，安装于 2026-12-23 10:34:51，见 `package-install-2.md`）。本报告按实际状态记录；上一版 8513788（`cb24824d…`）的安装/运行证据仍见 `package-install.md`，两版入口代码链路一致。
2. **当前有用户已打开的 `明窗.exe`（PID 38060）与 Host（PID 12092）在运行**：非本单启动，未杀、未关窗、未写入；仅只读读取命令行与发现文件作为入口证据。本单未启动新的真实窗口（遵守不打断用户；`followup-official.md` 已记录用户要求停止弹窗）。
3. **未做当前安装版 65a8c1d 的再次启动验证**：正常入口结论基于源码/打包脚本/安装目录静态核对 + 当前用户实例进程树 + `package-install.md`（8513788 同链路）运行验证；未重复做隔离启动/关窗退出复验。
4. **开发仓库仍保留旧 Electron 壳代码与开发回退**：`shell/`、`devDependencies.electron`、`app/main.mjs` 的 `resolveShellExecutable()`/`SHELL_ENTRY` 开发分支仍在仓库中；仅开发布局且 `明窗.exe` 不存在时可达，正式安装包无此文件/依赖，不影响安装版正常入口。是否清理开发回退由协调者另行决定（本单未改代码）。
5. **Rune 内保留测试/夹具入口**：`--scene`、`SKYLIGHT_SOURCE=host|fixture`、`SKYLIGHT_PERF_FEED`（`main.rs:798-809`）为既有测试路径，正常快捷方式不触发；非旧前端回退。
6. **`npm test` 基线总数变化**：由 2056 增至 2072（+16 通过测试，来自 `527168d` 之后新增/迁移测试），失败仍为同 9 条；跳过仍 10 条。未逐条重跑 `527168d` 全量（沿用 `evidence/perf-p0/before/baseline-failing-tests.txt` 与 `main-527168d-failing-tests.txt` 基线记录核对同名同因）。
7. **未改**：产品代码、测试、脚本、配置、REVIEW 历史文档；未 push、未合 main。
