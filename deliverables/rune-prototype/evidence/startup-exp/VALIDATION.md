# 启动体验优化：正式包重建、安装与 Windows 短验

- 角色：打包 / 安装 / Windows 短验执行者（非实现者、非复核者）；只做打包、安装、短验与证据记录，**未修改任何产品代码、测试、脚本、配置**。
- 对象：`rune-recon` 分支，源码 HEAD `9b85fdcd6dfa58da89a3f3297aaf4ba688289807`（复核报告提交，`sourceDirty=false`），产品改动为 `321adc4`。短验前工作树干净，未 push、未合 main、未改其它工作区/分支。
- 方式与约束：所有窗口均为真实 Windows 正式包 `payload\明窗.exe` + 隔离 `SKYLIGHT_HOME`（`D:\rune-startup-validate\*`），每个窗口 3–17.6s 后由 Win32 `WM_CLOSE` 关闭；**不截图**，证据只用 `STARTUP_METRICS`、帧日志（`SKYLIGHT_R3_FRAME_LOG`）、stderr/stdout、进程/发现/锁文件与 RPC 事实。未杀、未关 owner 的真实 `明窗.exe`/Host/MCP 进程。
- 结论摘要（详见各节与 `logs/`）：
  - 正式包重建与全部校验通过；临时目录安装（备份/快捷方式/拒绝覆盖/产物一致）通过；**官方覆盖安装首次被 owner 运行中的明窗锁定（按协调者选项 B 未重试、未杀进程），owner 关闭窗口后已于 2026-12-23 13:46 补做完成并核对通过**（见 §3.1）。
  - 冷启动 3 次：`host_ready` 中位 928.4ms、`sessions_confirmed` 中位 964.5ms，但 cold-2 为 1236.9ms；**`first_frame_presented` 中位 1389.7ms（目标 200ms 未达）**，首个 Drawn 中位 394.1ms。`cold-1/3` 确认 <1s（无提示），`cold-2` 与 3 次布局恢复（确认 1064.5–1178.2ms）按源码阈值会短暂到 Light 提示，如实记录为偏差。
  - 布局恢复 3 次：`layout_restored` 13.7–15.7ms（中位 14.4ms，≤500ms 目标达标），恢复字段完整、确认前未知态、确认后原地对账并按规则清理不存在选中/分栏、关闭持久化正确。
  - 已有 Agent（CLI 身份，`openedBy=agent`）SSH 会话附着：未重连/未重开（Host pid 与 `openedAt` 不变、`active=false`），窗口内/关闭后日志继续增长；SSH 不走 serial 订阅，故 `first_log_attached/first_log_line_applied` 按设计不产生（已核对源码并如实说明）。
  - 关窗后 3.3s 重开复用同一 Host；10.4s 重开取消退出；最后关窗后 45454ms Host 自行空闲退出并清理锁/发现文件、端口关闭。
  - 慢启动（**模拟**）与失败（**真实命名管道占用**）+ 重试恢复：分级阈值帧重绘、`diagnostics_open`、`retry`、恢复后 `host_ready/sessions_confirmed`、布局保留/对账、清理均得到证据；UI 视觉文案因不截图仅以源码/指标/headless 夹具佐证。

---

## 1. 环境与隔离

- 时间：2026-12-23（Asia/Shanghai）；Windows 10/11 + WSL2 Linux 6.18.40.1-microsoft-standard-WSL2；GPU `AMD Radeon R5 430`（wgpu Dx12）。
- 执行：WSL 内调用 Windows PowerShell 5.1（`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -File ...`）；正式包构建脚本内用 Windows `cargo`/Node，产物在 D 盘。
- 隔离环境变量（每个场景独立 `<home>`）：`SKYLIGHT_HOME=<home>`、`USERPROFILE=<home>`、`HOME=<home>`、`APPDATA=<home>\appdata`、`LOCALAPPDATA=<home>\localappdata`、`TEMP/TMP=<home>\tmp`、`IO_WORKBENCH_SHELL_SPAWN=never`；清除 `SKYLIGHT_SOURCE/INSTANCE/DISCOVERY/PERF_FEED/P1_METRICS/DEBUG_*/STDERR_LOG/DSH_*` 等继承变量；`SKYLIGHT_STARTUP_METRICS=1`、`SKYLIGHT_R3_FRAME_LOG=<out>\frames.csv` 仅用于采集。
- **隔离要点**：Rune 管道名 = `SHA256(USERPROFILE)[:12]` → `\\.\pipe\skylight.<hash>`，Node `os.homedir()` 也读 `USERPROFILE`；因此 `USERPROFILE` 必须指向隔离 home，否则会附着到 owner 的真实 Host。所有轮次的管道 hash、发现文件与日志均在各自隔离 home 下，未触碰真实 `%LOCALAPPDATA%\skylight`。
- owner 进程（短验前后核对均在，未操作）：`明窗.exe` pid 38060、Host node pid 12092（`...\Programs\Skylight\app\main.mjs --shell=never`）、MCP 代理 33600（dsh-desktop）/40636/7640（codex）。
- 所有临时目录/日志/辅助程序在 `D:\rune-startup-validate\`；证据日志已复制到本目录 `logs/`，临时目录已清理（见 §6 与 `logs/cleanup-check.txt`）。
- 协调者决策（Orca mail，`msg_a545655f800f`）：选 B——不改 owner 进程；用正式包 payload 内同 SHA 的 `明窗.exe` + 隔离 `SKYLIGHT_HOME` 完成短验，并用 `install.ps1` 装到临时目录验证备份/快捷方式机制；官方覆盖安装记「被 owner 运行中的明窗锁定、待 owner 关闭后重试」，不反复重试/不杀进程。（后续 owner 关闭明窗后已按新任务于 2026-12-23 13:46 补做完成，见 §3.1。）

---

## 2. 正式包重建与校验

命令（WSL 包装 Windows PowerShell 5.1，输出保存为构建日志）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b7-build-release.ps1
# 默认 OutRoot=D:\rune-b7-release，TargetDir=D:\rune-target；NodeRuntime 复用 D:\rune-b1-release\...\runtime (v24.15.0)
```

- 构建结果（`D:\rune-b7-release\b7-build.json`）：`ok=true`，`sourceHead=9b85fdcd6dfa58da89a3f3297aaf4ba688289807`，`sourceDirty=false`，`seconds=98.057`，`fileCount=1049`，`totalBytes=182906027`，`productionModules=19`，`nodeVersion=v24.15.0`，`nodeExeSha256=3331e1ff…b4a5`，`exeSha256=f4a452fbd125f696941cbf1c3bb7f542694586f758794ee29fa0070363e59b38`。
- `payload/VERSION`：`product=Skylight`、`version=0.4.0`、`sourceHead=9b85fdcd…9807`、`sourceDirty=False`、`builtAt=2026-12-23T12:57:00.0552681+08:00`、`nodeVersion=v24.15.0`、`nodeExeSha256=3331e1ff…b4a5`。
- 产物校验（见 `logs/build-package.txt`）：
  - 实际 `payload\明窗.exe` SHA256 = `f4a452fb…9b38`，与 `b7-build.json`/`package-manifest.json` 一致；
  - `package-manifest.json` 全部 **1049** 个文件逐一 SHA256 复核：0 不匹配，合计 182906027 字节；`payload/` 1045 文件，包根另有 `install.ps1`/`uninstall.ps1`/`rollback.ps1`/`README-安装与回滚.md`（+ manifest）。
  - PE：`machine=0x8664`、`optionalMagic=0x020B`（PE32+）、**`subsystem=2 (WINDOWS_GUI)`**、sections=7；资源目录含 `RT_ICON(3)` 与 `RT_GROUP_ICON(14)`（`hasIconGroup=true`、`hasIcon=true`）；`ExtractAssociatedIcon` 返回 32×32 图标。
  - 无 Electron / `shell` 旧目录 / `_node-prod` / staging 残留；`payload/node_modules` 为 19 个生产依赖目录（`package.json` 无 devDependencies/electron）。
  - 功能一致性：`payload/app/main.mjs` 与仓库 `app/main.mjs` SHA256 相同（`06cd340f…4393`），含 `IDLE_KEEP_ALIVE_MS` import、`liveness.markRunning()`、`idlePoll`、`cleanupOwnHostFilesSync`；`payload/host/host-liveness.js` 与仓库 `host/host-liveness.js` 相同（`3dcb7db8…28120`），含 `IDLE_KEEP_ALIVE_MS = 45_000`、`markRunning()`、空闲退出判定。

---

## 3. 安装验证（临时目录机制 + 官方覆盖安装补做）

- 临时目录验证（命令与完整输出见 `logs/install-temp.txt`）：目标 `D:\rune-startup-validate\install`，快捷方式重定向到 `D:\rune-startup-validate\shortcuts\{desktop,startmenu}`。
  1. 首次安装 `install.ps1 -Target ...`：exit 0，`ok=true`，`files=1045`，`backup=null`，生成桌面/开始菜单 `明窗.lnk`；两者 `TargetPath=D:\rune-startup-validate\install\明窗.exe`、`WorkingDirectory=...\install`、`IconLocation=...\install\icon\icon.ico,0`、`Description=Skylight`。
  2. 加 `-Force` 二次安装：exit 0；旧目录整体移入 `D:\rune-startup-validate\install.rune-backup-20261223-131429`（放入的标记文件在备份中存在、在新 target 中不存在）；`install-manifest.json` 的 `sourcePackage` 指向 `D:\rune-b7-release\明窗 0.4.0 正式包`，`backup` 记录正确。
  3. 不加 `-Force`：exit 1，`target is not empty; refusing to overwrite an existing installation ...`，target 未被改动。
  4. 安装产物一致性：target 文件数 1046 = payload 1045 + `install-manifest.json`；`VERSION` sourceHead 正确；安装 exe SHA256 = payload exe SHA256 = `f4a452fb…9b38`。
- **官方覆盖安装（首次尝试，短验阶段）**（`C:\Users\Administrator\AppData\Local\Programs\Skylight -Force`）：首次尝试 exit 1，`Move-Item` 报“另一个进程正在使用此文件，因此该进程无法访问此文件”（旧安装目录被 owner 运行中的 `明窗.exe` 锁定）。未 kill/未关 owner 进程，未反复重试。核对旧安装未被改动：`VERSION sourceHead=65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`，旧 exe SHA256 `bb3fa9d5…29d69`；既有备份仍为 `20261222-*` 与 `20261223-022749/103449`，本次失败未产生新备份。

### 3.1 官方覆盖安装补做（owner 关闭明窗后，2026-12-23 13:46 +08:00）

- **前置检查**（2026-12-23T13:46:15+08:00）：`C:\Users\Administrator\AppData\Local\Programs\Skylight` 相关进程中已无 `明窗.exe`、无真实 Host（`app\main.mjs --shell=never`）进程；仍有 3 个既有 MCP proxy 进程（pid 33600 `--agent-name dsh-desktop`、40636/7640 `--agent-name codex`），本次未杀/未操作/未重启。未启动任何真实窗口或 Host（按 owner 要求不自动弹窗）。
- **正式包未被改动复核**：`D:\rune-b7-release\b7-build.json` 仍 `ok=true`、`sourceHead=9b85fdcd6dfa58da89a3f3297aaf4ba688289807`、`sourceDirty=false`、`fileCount=1049`、`totalBytes=182906027`、`exeSha256=f4a452fbd125f696941cbf1c3bb7f542694586f758794ee29fa0070363e59b38`；`package-manifest.json` 全部 1049 个文件逐一 SHA256 复核 0 不匹配；`payload\明窗.exe` SHA256 未变。无需重建。
- **执行命令**：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\rune-b7-release\明窗 0.4.0 正式包\install.ps1" -Target "C:\Users\Administrator\AppData\Local\Programs\Skylight" -Force`；启动 13:46:44.120、结束 13:46:46.865，`EXIT=0`。
- **安装输出**（完整见 `logs/official-install.txt`）：`ok=true`、`target=C:\Users\Administrator\AppData\Local\Programs\Skylight`、`version=0.4.0`、`backup=C:\Users\Administrator\AppData\Local\Programs\Skylight.rune-backup-20261223-134644`、`files=1045`、`shortcuts=["C:\Users\Administrator\Desktop\明窗.lnk","C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\明窗.lnk"]`、`manifest=...\Skylight\install-manifest.json`。
- **安装目录核对**（`verifiedAt=2026-12-23T13:47:41.8275918+08:00`）：
  - `install-manifest.json`：`installedAt=2026-12-23T13:46:46.6261174+08:00`、`sourcePackage=D:\rune-b7-release\明窗 0.4.0 正式包`、`backup=...Skylight.rune-backup-20261223-134644`、`files=1045`；target 文件数 1046 = payload 1045 + `install-manifest.json`；与 payload 全部 1045 文件逐一 SHA256 对比 0 差异，额外文件仅 `install-manifest.json`。
  - `VERSION`：`product=Skylight`、`version=0.4.0`、**`sourceHead=9b85fdcd6dfa58da89a3f3297aaf4ba688289807`**、**`sourceDirty=False`**、`builtAt=2026-12-23T12:57:00.0552681+08:00`、`nodeVersion=v24.15.0`、`nodeExeSha256=3331e1ff…b4a5`、`nodeLicenseSha256=8efdacdc…220c`。
  - SHA256（安装 = payload = 仓库）：`明窗.exe` = **`f4a452fbd125f696941cbf1c3bb7f542694586f758794ee29fa0070363e59b38`**（等于 `b7-build.json` `exeSha256`）；`host/host-liveness.js` = `3dcb7db830cfdc442adee3952d80294d644d2b42dc4374e5cf20d68125528120`；`app/main.mjs` = `06cd340f7b195314250861e7ff6c293f394f7fb1e6d48c09947fe90e089f4393`；`mcp/proxy.mjs` = `db308e75eca96c4218240d80e25cd0620b745b719af5bc7b6228435b0aec2482`。
  - 快捷方式（两处均存在）：`C:\Users\Administrator\Desktop\明窗.lnk` 与 `C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\明窗.lnk`；两处均 `TargetPath=C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe`、`WorkingDirectory=C:\Users\Administrator\AppData\Local\Programs\Skylight`、`IconLocation=C:\Users\Administrator\AppData\Local\Programs\Skylight\icon\icon.ico,0`、`Description=Skylight`。
  - 备份：`C:\Users\Administrator\AppData\Local\Programs\Skylight.rune-backup-20261223-134644` 存在，文件数 1046，备份 `VERSION sourceHead=65a8c1d08f29de521c84f9bfdbdde3d0b8773bc5`、旧 exe SHA256 `bb3fa9d590a789e71e8924d5e1aa5d2bb0040eb1473b0f21b10a8dbf8b429d69`；全部备份共 10 个（原 9 个不变 + 新增 `20261223-134644`）。
  - 安装后进程：未启动 `明窗.exe` 或 Host；仅原有 3 个 MCP proxy 进程（33600/40636/7640）仍在（未操作）。
- **结论**：官方覆盖安装补做成功；安装目录与 payload/仓库哈希一致，新备份（旧 65a8c1d）完整，桌面/开始菜单快捷方式指向 `Skylight\明窗.exe`。未自动启动新版本窗口验证（尊重 owner 要求）；下次 owner 手动启动即为 `sourceHead=9b85fdc` 版本。

---

## 4. Windows 短验逐项

通用启动方式（所有轮次）：`payload\明窗.exe [--window-script <json>]`，隔离环境变量同上；`SKYLIGHT_STARTUP_METRICS=1`、`SKYLIGHT_R3_FRAME_LOG=<out>\frames.csv`；`Start-Process` 重定向 stdout/stderr；等待可见顶层窗口（标题 `Skylight`）或预设时长后 `PostMessage(hwnd, WM_CLOSE, 0, 0)`，验证 Rune 自行退出（无 killFallback）；仅对本次隔离 Host 用 `POST /rpc` `host.shutdown` 清理（除空闲退出/失败轮按自然退出或专用构造清理）。每轮原始日志见 `logs/raw-*.stderr.log` 与 `raw-*.frames.csv`。

### 4.1 冷启动 3 次（无布局文件、无 Host）

命令形态：`payload\明窗.exe`，窗口约 4s 关闭；每轮独立 `home-cold-N`。证据：`logs/cold-summary.txt`、`raw-cold-N.*`。

| 轮次 | windowSeen(ms) | frame ready(ms) | 首个 Drawn(ms) | first_frame_presented(ms) | host_ready(ms) | sessions_confirmed(ms) | close / cleanup |
|---|---:|---:|---:|---:|---:|---:|---|
| cold-1 | 431 | 458.222 | 385.262 | 1388.783 | 918.763 | 954.785 | post-wm-close / RPC 206ms，锁/发现已清 |
| cold-2 | 682 | 732.261 | 652.815 | 1741.765 | 1189.737 | 1236.905 | post-wm-close / RPC 241ms，锁/发现已清 |
| cold-3 | 428 | 476.617 | 394.124 | 1389.687 | 928.388 | 964.528 | post-wm-close / RPC 239ms，锁/发现已清 |
| 中位（范围） | — | 476.617 (458.2–732.3) | 394.124 (385.3–652.8) | **1389.687 (1388.8–1741.8)** | 928.388 (918.8–1189.7) | 964.528 (954.8–1236.9) | 3/3 正常退出，killFallback=false |

- 首帧为完整框架而非等待页：`payload\明窗.exe --scene r1-startup --tree ... --settle` 的 headless 树含 `sh-topbar`/`sh-sidebar`/`tree-skeleton`/`content-skeleton`/`tabs-skeleton`/`log-skeleton`，`host-status` 文本“恢复中”，`new-session`/`layout-toggle` disabled，无“正在启动/等待/暂无/已连接/本地服务”文案（`logs/r1-startup-headless.txt`、`r1-startup-tree-excerpt.json`；注意这是 `host_preview` 夹具，不是真实窗口截图）。
- **首帧 200ms 目标未达**：`first_frame_presented` 1388.8–1741.8ms；首个 Drawn 385.3–652.8ms；`FIRST_SCREEN_MS`（stderr）401/668/415ms。与目标存在明显差距，如实记录（本机 AMD Radeon R5 430 / Dx12、正式 release 包）。
- **<1s 无加载提示**：metrics 不输出单独的 hint 事件；按 `startup.rs` 阈值（1.0/3.0/10.0s）核对：cold-1/3 的 `sessions_confirmed` 为 954.8/964.5ms（<1s → `HintLevel::None`，无提示）；**cold-2 为 1236.9ms（>1s），1.000–1.237s 期间按源码应显示 Light 轻提示**。未见等待页/旧空态（headless 树佐证）。

### 4.2 布局恢复 3 次（预写布局 + 选中不存在会话）

预写 `<home>\skylight\io-workbench.shell.layout`：

```json
{"v":1,"sidebarOpen":true,"sidebarWidth":340.0,"selected":"s-missing","tabs":["s-missing","s-other"],"split":"s-other","splitVertical":true,"window":{"w":1120.0,"h":720.0}}
```

每轮 `home-layout-N` 冷启动（无 Host），约 4s 后 WM_CLOSE。证据：`logs/layout-summary.txt`、`raw-layout-N.*`。

| 轮次 | layout_restored(ms) | restored 字段 | host_ready(ms) | sessions_confirmed(ms) | first_frame_presented(ms) | 关闭后布局 |
|---|---:|---|---:|---:|---:|---|
| layout-1 | 14.395 | true, tabs=2, selected=s-missing, width=340, split=s-other, vertical=true, window=1120x720 | 1020.475 | 1066.630 | 1427.512 | selected=null,tabs=[],split=null,vertical=false,width=340,window=1120x720 |
| layout-2 | 15.654 | 同上 | 1029.544 | 1064.496 | 1777.294 | 同上 |
| layout-3 | 13.653 | 同上 | 1141.915 | 1178.232 | 1541.727 | 同上 |
| 中位（范围） | **14.395 (13.653–15.654)** | 3/3 一致 | 1029.544 | 1066.630 | 1541.727 | 3/3 一致 |

- **目标核对**：`layout_restored` 中位 14.4ms ≤500ms 达标；3 次均先恢复布局（~14ms）后 Host 确认（1.02–1.18s）；`sessions_confirmed` 均 `count=0 selected= tabs=0`，不存在的 `s-missing` 选中与 `s-other` 分栏按规则清理，未发设备 RPC（源码/对账结果）。
- 未确认期间未知态：源码 `State::default` 同步加载布局后以恢复的 tabs/selected/split 进入未确认骨架（骨架/禁用操作/“恢复中”，`host_adapter.rs` confirmed 口径），host 确认前不清空恢复选中（REVIEW-r2 B2 修复）；真实窗口未截图，慢启动模拟轮把该窗口期延长到约 14.2s（见 4.6）。关闭持久化保留 window 1120×720 与 width 340，清掉不存在选中/分栏。
- **偏差**：3 次 `host_ready/sessions_confirmed` 均 >1s（1.02–1.18s），按源码阈值会短暂出现 Light 提示。

### 4.3 已有 Agent 会话附着（真实授权 SSH Mac 会话）

步骤（`home-attach`；`logs/attach-summary.txt`、`raw-attach.*`）：
1. 手动启动正式包 Host：`payload\runtime\node.exe payload\app\main.mjs --shell=never`（隔离 home）；discovery `host-19956-onhl8d0k.json`，pid 19956，protocol 2，health `state=running/version=0.4.0`，锁管道与 `SHA256(USERPROFILE)[:12]` 一致。
2. Agent 身份（CLI token / client kind `cli`，`openedBy=agent`）：`payload\runtime\node.exe payload\scripts\serial-cli.mjs ssh-open --host 127.0.0.1 --port 2223 --user a001 --identity-file C:\Users\Administrator\.ssh\mac_id_ed25519 --name rune-startup-agent` → exit 0，`session id=ssh-1`、`sessionType=ssh`、`openedBy=agent`、`openedAt=1798003471254`；仅执行 echo 简单命令（未接真机/其它主机）。
3. 预写布局 `selected=ssh-1, tabs=["ssh-1"], width=360, window=1280x820`；打开前执行 `ssh-exec echo ATTACH-BEFORE-1`；启动 `payload\明窗.exe`，窗口内（约 2.6s）执行 `ssh-exec echo ATTACH-DURING-2`；约 4.2s WM_CLOSE。
4. 启动指标：`layout_restored 14.150ms restored=true selected=ssh-1 width=360 window=1280x820` → **`host_ready 427.542ms`** → **`sessions_confirmed 465.779ms count=1 selected=ssh-1 tabs=1`**（<1s，无提示）→ `first_frame_presented 1418.817ms`。
5. 同一 Host / 不重连不重开：窗口关闭后 discovery 仍为 pid 19956 / `host-19956-onhl8d0k.json`；`sessions.list` 前后 session id 均 `ssh-1`、`openedAt` 均 `1798003471254`（未变）、`openedBy=agent`、`active=false`、`state=open/presence=online`；`stats` 由 `bytes=598, lines=7` 增至 `bytes=944, lines=13`（窗口内/关闭后各一次 exec）。关闭窗口后再执行 `echo ATTACH-AFTER-3` 成功，snapshot/transcript 中 `ATTACH-BEFORE-1` 原有、`ATTACH-DURING-2` 与 `ATTACH-AFTER-3` 新增；关闭时 Host 仍存活，之后仅由 RPC 清理（pid 19956，232ms，锁/发现已清）。会话在窗口关闭后仍在 Host。
6. **`first_log_attached` / `first_log_line_applied` 未出现（按设计）**：源码 `plan_subscriptions` 仅对 `session_type == "serial"` 订阅 `/serialLog/stream` 并触发这两项指标；SSH 会话走 `start_pty` → `/serialLog/ssh/terminal/stream?screen=1&sessionId=...`（`HostEvent::Pty` → `ssh::frame`），不走串口日志流。实际附着以 `sessions_confirmed selected=ssh-1`、窗口内/关闭后 `ssh-exec` 与 transcript 增长为证。

### 4.4 关窗 → 快速重开（复用同一 Host）

证据：`logs/reuse-idle-summary.txt` A 轮、`raw-reuse-run1..3.*`。同一隔离 `home-reuse`，不调用清理；3 个窗口（~3.5s/3s/3s）。
- run1 冷启动：`host_ready 1053.063ms`、`sessions_confirmed 1089.512ms`；close 后 Host 存活 pid 41508；关窗后 **3261ms** 检查 alive=true、同一 discovery `host-41508-gpn4onmk.json`、锁存在。
- run2 重开：`host_ready 467.292ms`、`sessions_confirmed 508.541ms`；discovery pid 仍 41508、文件仍同一个（无新 Host、单发现文件）；关窗后 **10372ms**（≈10.4s，<45s）检查 alive=true，同一 pid/文件/锁。
- run3 重开（约 10.4s）：`host_ready 518.836ms`、`sessions_confirmed 578.352ms`；仍为 pid 41508 / 同一 discovery；关窗后未再拦截，Host 随后自然退出，目录仅剩 `io-workbench.shell.layout`（无 lock/discovery）。
- 说明：实际重开发生在关窗后约 3.3s（2–4s 要求内；`sinceClose1Ms=3261` 含 Rune 退出后脚本 sleep 2.5s 的采样点）。该轮 harness 的 idle 轮询脚本有一次反向判空错误，故不采用该文件 idle 字段；精确空闲退出时间由 B 轮单独测量。

### 4.5 10s 保活内重开取消退出 + 最后关窗后空闲退出

证据：`logs/reuse-idle-summary.txt` B 轮、`raw-idle-runA|B.*`。同一隔离 `home-idle`，无任何 CLI/MCP/RPC 客户端（只用只读进程/文件观测）。
- runA 冷启动：`host_ready 1035.150ms`、`sessions_confirmed 1075.900ms`；关窗后 Host pid 31112 存活。
- A 关窗后 **10013ms** 检查 alive=true、同 pid、单 discovery、lock=true；随后 runB 重开：`host_ready 482.572ms`、`sessions_confirmed 524.583ms`，仍为 pid 31112 / `host-31112-amkytvov.json`。
- B 关窗后继续观测：相对 A 关窗 45091ms/46298ms/47239ms/50101ms/55066ms/58091ms 等检查点均 alive=true（若未取消应在 A+~45s 退出）；**B 关窗后 45454ms（相对 A 关窗 58705ms）检测到进程退出**（≥45s；由 500ms `idlePoll` 判定）。
- 退出后：`processAfter=null`、`lockExists=false`、`discoveryFiles=[]`、skylight 目录仅剩 `io-workbench.shell.layout`；对原监听地址 TCP 连接开放=false（端口已关闭）。**未调用 Stop-IsolatedHost，退出为 Host 自行完成**（`cleanupOwnHostFilesSync` 仅删本进程锁与发现文件，不碰无关文件）。

### 4.6 慢启动 / 分级提示 / 重试恢复（**慢启动为模拟，明确标注**）

- 性质：正常正式包在本机冷启动约 1s，无法稳定自然产生 >10s 慢启动。使用临时复制 `D:\rune-startup-validate\payload-slow`：`明窗.exe` SHA256 与正式包完全相同（`f4a452fb…9b38`）；`runtime\node-real.exe` 与正式包 `runtime\node.exe` SHA256 完全相同（`3331e1ff…b4a5`）；仅把 `runtime\node.exe` 换成 5KB 包装器 `SlowNode.exe`（等 `RUNE_SLOW_RELEASE_FILE` 出现，最长 60s，再原样启动 `node-real.exe` 并转发退出码）。**阻塞是包装器人为延迟，不是 Host 本身慢**，用于验证 Rune 启动状态机，不能当作 Host 性能证据。
- 条件与时间线（`logs/slow-simulation-summary.txt`、`raw-slow.*`）：预写布局同 4.2（`selected=s-missing` 等）；窗口脚本 `[{"t":10.6,"tap":"startup-diagnostics-toggle"},{"t":12.5,"tap":"startup-retry"}]`（t 相对首个呈现帧）；harness 在启动后 **13529ms** 写 release 文件，包装器随后启动真实 Host；窗口 17.5s 后 WM_CLOSE。
- `STARTUP_METRICS`：`layout_restored 17.651ms restored=true tabs=2 selected=s-missing width=340 split=s-other vertical=true window=1120x720` → `first_frame_presented 1460.492ms` → **`diagnostics_open 12098.713ms attempt=0 phase=starting`** → **`retry 14016.543ms attempt=1 phase=starting`** → **`host_ready 14260.539ms`** → **`sessions_confirmed 14301.774ms count=0 tabs=0`**。
- 帧与阈值：`frames.csv` Drawn 在 `1006.271ms`、`2607–3003ms`、`10004.803ms`、`12022.564/12158.723ms`、`13922–14078ms`、`14354.926ms` 等有重绘，与 `startup.rs` 的 1.0s/3.0s/10.0s `next_wake` 阈值一致；12.099s 点 `startup-diagnostics-toggle` 生效（证明 ≥10s 后 Retry/诊断入口已存在且可点），14.017s 点 `startup-retry` 生效（`retry attempt=1`）。
- 恢复与保留：release 后 Host 就绪（`host_ready/sessions_confirmed` 出现），单 Host（node-real pid 42384，parent wrapper 14944）；关闭后 Host 存活，随后 RPC 清理（194ms）；wrapper 随子进程退出，`payload-slow` 进程 0、discovery/lock 已清。`layoutAfter` 保留 `window 1120x720`、`sidebarWidth 340.0`，`selected/tabs/split` 已对账清空。
- 说明：本轮 retry 点击发生在包装器等待 release 期间（`ensure_host` 尚未返回），Host 仍于 release 后就绪；重试直接触发重新发现/启动的完整闭环由 4.7 失败轮证明。banner 自动撤下/诊断自动收起为源码 `note_startup_confirmed`（`host_adapter.rs:577-581`）与 `phase=Ready` 行为；未截图，不能提供 UI 视觉证据。

### 4.7 失败与重试恢复（**真实命名管道占用阻塞**）

- 构造（`logs/fail-recovery-summary.txt`、`raw-fail.*`）：独立辅助进程 `pipe-holder.exe` 占用本次隔离实例的命名管道 `\\.\pipe\skylight.91e20c3dcb0e`，接受连接但不回 hello，直到 release 文件出现才退出释放；正式包 payload 未改动。harness 启动后 10062ms 写 release 文件，holder 在 226ms 内退出（holder 启动时 alive=true；原 summary 的 `holderAliveAtRelease` 在写文件后采样有竞态为 false，不采用）。
- 条件：预写布局同 4.2；窗口脚本 `[{"t":9.5,"tap":"startup-diagnostics-toggle"},{"t":11.0,"tap":"startup-retry"}]`；窗口 16s 后 WM_CLOSE。
- `STARTUP_METRICS`：`layout_restored 14.113ms restored=true tabs=2 selected=s-missing width=340 split=s-other vertical=true window=1120x720` → `first_frame_presented 1491.820ms` → **`host_error 2671.189ms phase=failed error="Host 进程提前退出（exit code: 1）：[host] 启动失败：listen EBUSY: resource busy or locked \\\\.\\pipe\\skylight.91e20c3dcb0e"`** → **`diagnostics_open 11040.257ms attempt=0 phase=failed`** → 释放阻塞后 **`retry 12558.604ms attempt=1 phase=starting`** → **`host_ready 13258.556ms`** → **`sessions_confirmed 13259.656ms count=0 tabs=0`**。
- 核对：失败（真实 OS/Node EBUSY 错误）后内容/布局保留（`layout_restored` 字段保留；源码 Error 分支不清内容）；11.04s 诊断入口可点且 `phase=failed`；诊断面板技术细节由 `startup.rs::diagnostics_lines` 生成（阶段/已等待秒/重试次数、Host 运行/版本/确认会话/tab、`最近错误` 原文、管道/锁/发现目录/实例、生命周期与启动事件尾部）；重试后 Host 重新启动就绪（~700ms），`layoutAfter` 保留 `window 1120x720`/`width 340.0` 并清空不存在的 `selected/tabs/split`；close 后 Host pid 39400 存活，RPC 清理 207ms，holder 已退出，目录只剩布局文件。
- 未截图：banner 自动撤下、诊断自动收起与具体中文文案按源码/测试与指标推断，标注为未视觉验证。

---

## 5. 实测时间总表（ms，均为真实窗口；慢启动模拟已标明）

| 场景 | 指标 | 各轮/结果 | 中位或单值 | 目标/判定 |
|---|---|---|---:|---|
| 冷启动 ×3 | first_frame_presented | 1388.783 / 1741.765 / 1389.687 | 1389.687 | 目标 200ms：**未达** |
| 冷启动 ×3 | 首个 Drawn（frame log） | 385.262 / 652.815 / 394.124 | 394.124 | 未达 200ms |
| 冷启动 ×3 | host_ready | 918.763 / 1189.737 / 928.388 | 928.388 | — |
| 冷启动 ×3 | sessions_confirmed | 954.785 / 1236.905 / 964.528 | 964.528 | cold-2 >1s 会短暂 Light 提示 |
| 布局恢复 ×3 | layout_restored | 14.395 / 15.654 / 13.653 | 14.395 | 中位 ≤500ms：**达标** |
| 布局恢复 ×3 | host_ready / sessions_confirmed | 1020.475–1141.915 / 1064.496–1178.232 | 1029.544 / 1066.630 | 均 >1s（Light 提示偏差） |
| 布局恢复 ×3 | first_frame_presented | 1427.512 / 1777.294 / 1541.727 | 1541.727 | 200ms 未达 |
| Agent 附着 | host_ready / sessions_confirmed | 427.542 / 465.779 | — | <1s，无提示；不重连不重开 |
| 快速重开 | run2 / run3 host_ready | 467.292 / 518.836 | — | 复用同一 Host pid |
| 保活取消 | 重开时机 / 退出时刻 | A 后 10013ms 重开；B 关窗后 45454ms 退出（A 后 58705ms） | 45454 | 重开取消退出；空闲退出 ≥45s |
| 慢启动模拟 | host_ready / sessions_confirmed | 14260.539 / 14301.774 | — | 模拟；diagnostics_open 12.099s、retry 14.017s |
| 失败（真实占用） | host_error / host_ready after retry | 2671.189；retry 12.559s → ready 13.259s、confirmed 13.260s | — | 失败保留内容/诊断可点/重试恢复 |

---

## 6. 异常与偏差（如实记录）

1. **首帧 200ms 目标未达**：本机正式 release 冷启动 `first_frame_presented` 1.39–1.78s，首个 Drawn 385–653ms，`FIRST_SCREEN_MS` 401–668ms；与 200ms 目标差距明显，未修改产品（本任务只验证）。首帧结构为完整框架骨架（headless 夹具树 + 无等待页），但呈现/调度慢于目标。
2. **<1s 无加载提示仅部分成立**：cold-1/3 确认 954.8/964.5ms（<1s，无提示）、Agent 附着 465.8ms（<1s），但 cold-2 1236.9ms 与 3 次布局恢复 1064.5–1178.2ms 均越过 1.0s，按 `startup.rs` 阈值会短暂出现 Light 提示（没有独立 hint metrics，依据为确认时刻+阈值源码+帧重绘）。
3. **stderr 日志格式小异常**：`FIRST_SCREEN_MS=` 偶有与下一条 `STARTUP_METRICS` 粘连（如 layout-1 的 `FIRST_SCREEN_MS=442STARTUP_METRICS event=host_ready...`）或空值（layout-2/3、idle-A 的 `FIRST_SCREEN_MS=STARTUP_METRICS ...`）；解析器按出现位置扫描 `STARTUP_METRICS `，首帧时间以 `first_frame_presented`/帧日志为准。
4. **SSH 无 `first_log_attached/first_log_line_applied`**：按源码设计仅 serial 会话订阅串口日志流并输出该指标；SSH 走 PTY 终端流，附着与日志增长以 `sessions_confirmed`、`ssh-exec`、snapshot/transcript 证明（§4.3）。
5. **慢启动为包装器模拟**：明确标注为 `payload-slow` 包装器人为延迟，不是 Host 真实慢启动；慢启动轮点击 retry 时 `ensure_host` 正在等待包装器启动，重试后 Host 仍按 release 时间就绪（重试令牌被成功吸收）；真实重试恢复闭环由 §4.7 的真实管道占用失败轮提供。失败轮 `holderAliveAtRelease` 原始字段有写后采样竞态（记录为不采用，以 aliveBefore=true 与 226ms 内退出为准）。
6. **UI 视觉未验证**：按任务约束不截图；banner 文本/自动撤下/诊断面板行内容、骨架布局等仅由 `STARTUP_METRICS`（`diagnostics_open`/`retry`/`host_error`）、帧重绘、源码与现有单测、headless `r1-startup` 树佐证，不能替代真实窗口视觉验收。
7. **官方覆盖安装首次受阻、后补做完成**：短验阶段首次尝试因 owner 运行中的明窗锁定而 exit 1（未杀进程、未反复重试）；owner 关闭明窗与 Host 后已于 2026-12-23 13:46 补做成功，核对见 §3.1。
8. **harness 一处自纠**：快速重开轮的临时脚本空闲轮询把 alive 判空写反，导致该轮 JSON 的 `idle` 字段无效；已改用独立 `home-idle` 轮次精确测量（§4.5），并在 `reuse-idle-summary.txt` 明示不采用。

---

## 7. 旧路径清理检查

- **临时路径清理**：`D:\rune-startup-validate\`（`home-*`、`runs\`、`logs\`、`headless\`、`install\`、`install.rune-backup-20261223-131429`、`shortcuts\`、`payload-slow\`、`pipe-holder.exe`、`SlowNode.cs`、辅助 ps1 等）已整体删除；删除前已将 43 个小文本日志复制到 `evidence/startup-exp/logs/`。验证结果见 `logs/cleanup-check.txt`。
- **进程/窗口/端口**：短验结束后无任何隔离 `明窗.exe`/Node Host/ssh/pipe-holder 进程、无测试窗口、无隔离端口/发现文件残留；owner 的真实 `明窗.exe` pid 38060、Host 12092、MCP 代理 33600/40636/7640 均在且未被操作（短验前后一致）。
- **官方安装/备份**：短验阶段官方 `Skylight` 目录保持旧版（sourceHead `65a8c1d…`、exe `bb3fa9d5…`），既有 9 个备份不变；owner 关窗后补做覆盖安装（§3.1）：旧目录整体移入 `Skylight.rune-backup-20261223-134644`（保留旧 65a8c1d/bb3fa9d5 与 1046 文件），新安装为 9b85fdc/f4a452fb，备份共 10 个。
- **旧入口/旧路径残留**：正式包无 Electron/`shell`/`_node-prod`/staging；`r1-startup` headless 树无“正在启动/等待/暂无/已连接/本地服务”旧等待页或空态文案（仅骨架、“恢复中”、禁用操作）；Host 空闲退出只删除自己的锁与 `host-<pid>-*.json`，本次实测退出后目录只剩布局文件（无残留锁/发现）。
- **产品代码零改动**：`git diff 9b85fdc HEAD -- app host mcp scripts deliverables/rune-prototype/app` 为空（本次仅新增证据/README）。

---

## 8. 未验证项与边界

- **OS 关机/注销信号投递**（WM_QUERYENDSESSION/关机流程、Node 信号处理在真实 OS 关机下的行为）未测；空闲退出/`WM_CLOSE`/RPC `host.shutdown` 已测。
- **真实串口硬件/COM 设备**：未打开任何真实 COM 设备（仅存在 COM19，未触碰）；无烧录/OpenOCD/调试任务；只用授权 SSH Mac（`127.0.0.1:2223`，a001）做 echo 简单命令，未接真机/其它主机。
- **长时间稳定性**：只做 3–17.6s 短窗口与最长 ~58.7s 空闲等待，未做小时级稳定性、反复开关压力或高负载/多会话并发；未验证真实 >10s 的 Host 自身慢启动（4.6 为模拟，4.7 为启动失败+重试）。
- **UI 视觉/真人输入**：不截图；未真人点击/键盘输入（`--window-script` + Win32 WM_CLOSE/只读观测）；DPI 缩放、多显示器、主题/外观、banner 精确几何与文案视觉、诊断面板滚动/复制等未验证。
- **布局边界**：有效选中+不存在选中、有效与不存在分栏恢复/对账已测；**存在且有效的 split 双栏实时渲染**、损坏布局文件的降级回退仅依赖源码/现有单测，未在真实窗口覆盖。
- **安装**：临时目录安装的备份/快捷方式/拒绝覆盖/文件一致性已验证；临时安装目录内 exe 与 payload 同 SHA256 但未从临时安装目录再次启动（短验直接用 payload 同 SHA 可执行文件，按选项 B）；官方覆盖安装已于 2026-12-23 13:46 补做并核对（§3.1），**补做后未启动安装目录的真实窗口/Host（按 owner 要求不自动弹窗），新版本首次启动未在补做后复测**。
- **指标口径**：`first_frame_presented` 为 Rune 首次 `on_frame_presented`；`first Drawn` 为帧日志首个 Drawn 编码帧；两者与 `FIRST_SCREEN_MS` 口径不同，均在 §4/§5 分列，不混用。

---

## 9. 证据文件索引（`logs/`）

- 汇总：`build-package.txt`、`install-temp.txt`、`official-install.txt`、`cold-summary.txt`、`layout-summary.txt`、`attach-summary.txt`、`reuse-idle-summary.txt`、`slow-simulation-summary.txt`、`fail-recovery-summary.txt`、`r1-startup-headless.txt`、`r1-startup-tree-excerpt.json`、`cleanup-check.txt`
- 原始 STARTUP_METRICS/帧日志（已规范化 LF/UTF-8，无 NUL）：`raw-cold-1..3.{stderr.log,frames.csv}`、`raw-layout-1..3.*`、`raw-attach.*`、`raw-reuse-run1..3.*`、`raw-idle-runA|B.*`、`raw-slow.*`（含 window-script.json/stdout）、`raw-fail.*`（含 window-script.json/stdout）。
- 复核文档索引见同目录 [README.md](README.md)。
