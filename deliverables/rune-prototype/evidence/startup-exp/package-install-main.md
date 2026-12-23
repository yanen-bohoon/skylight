# U-Rune 合入 main 后正式包重建与安装（sourceHead 57fba4d）

- 角色：打包 / 安装 / 安装核对执行者；未改产品代码、测试、脚本与配置，未 push，未启动真实窗口，未截图，未杀任何进程。
- 对象：`main` HEAD `57fba4da6eaff3c4ae8d2a26182331cab33922e6`（含 Rune 正式前端替代 Electron、启动并行显示策略 b01c637、DX12 通用堆 65536 预算 eea6393）。构建前工作树干净。
- 结论：正式包重建与校验通过；官方覆盖安装成功，安装目录、快捷方式、新备份全部核对通过。owner 人肉验证 item 164（冷启动/热重开/忙碌光标/首次实际可见/会话确认不闪空页/超时与失败恢复）尚未执行，本记录不含窗口实测。

---

## 1. 正式包重建与校验

命令（WSL 调用 Windows PowerShell 5.1；`OutRoot=D:\rune-b7-release`，`TargetDir=D:\rune-target` 全落 D 盘，C 盘未写 target）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File deliverables/rune-prototype/scripts/b7-build-release.ps1
```

`b7-build-release.ps1` 先调用 `deliverables/rune-prototype/scripts/dx12/prepare.ps1`（复用 `D:\rune-vendor` 快照并按 65536 配方准备 `.rune`），再 `cargo build --release --target-dir D:\rune-target`，随后装配 Node 运行时与生产依赖。

- `D:\rune-b7-release\b7-build.json`：`ok=true`、`sourceHead=57fba4da6eaff3c4ae8d2a26182331cab33922e6`、`sourceDirty=false`、`exeSha256=a5c4ac44f657ba723824c7b49621c7a356bbfe7a01d8db40a0eb1bb37bd1bb97`、`fileCount=1049`、`totalBytes=183149269`、`productionModules=19`、`nodeVersion=v24.15.0`、`nodeExeSha256=3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5`、`seconds=184.594`。
- 默认目录就绪确认：`D:\rune-b7-release`、`D:\rune-target`、`D:\rune-b1-release\明窗 发布验证\runtime`、`D:\rune-vendor` 均存在；`C:\rune-target` 不存在。
- `payload/VERSION`：`product=Skylight`、`version=0.4.0`、`sourceHead=57fba4da6eaff3c4ae8d2a26182331cab33922e6`、`sourceDirty=False`、`builtAt=2026-12-23T16:53:30.6648419+08:00`、`nodeVersion=v24.15.0`、Node 与 LICENSE SHA 与 `b7-build.json` 一致。
- `package-manifest.json`：`fileCount=1049`，与实际文件数一致（payload 1045 文件 + 包根 `install.ps1`/`uninstall.ps1`/`rollback.ps1`/`README-安装与回滚.md`）。
- `payload\明窗.exe` SHA256 实测 `a5c4ac44f657ba723824c7b49621c7a356bbfe7a01d8db40a0eb1bb37bd1bb97` = `b7-build.json` `exeSha256`。
- PE 核对：MZ/PE32+（`0x020B`）、**`subsystem=2 (WINDOWS_GUI)`**；资源目录含 `RT_ICON(3)` 与 `RT_GROUP_ICON(14)`，内嵌 PNG 图标（1155 字节）；`payload/icon/icon.ico` 30644 字节（`00 00 01 00` ICO 头）、`icon.svg` 678 字节。
- `payload/app`、`payload/host`、`payload/mcp` 与仓库对应目录 robocopy 逐文件比对 0 差异（排除 `.rune`）；关键文件 SHA 三方一致（payload = 安装 = 仓库）：
  - `app/main.mjs` = `06cd340f7b195314250861e7ff6c293f394f7fb1e6d48c09947fe90e089f4393`（含 `IDLE_KEEP_ALIVE_MS` import、`liveness.markRunning()`、`liveness.beginStop`、`idleKeepAliveMs` 默认 45s、`windowShow` 首次显示逻辑）
  - `host/host-liveness.js` = `3dcb7db830cfdc442adee3952d80294d644d2b42dc4374e5cf20d68125528120`（`IDLE_KEEP_ALIVE_MS = 45_000`）
  - `host/project-actions.js` = `980bc230f41dfaa2b58c2f9a1d4de9fa78b76e7ea050057764dbda7df08d6b4c`
  - `mcp/proxy.mjs` = `db308e75eca96c4218240d80e25cd0620b745b719af5bc7b6228435b0aec2482`
  - `scripts/serial-cli.mjs` = `bd3169c6082e6be516d2c545226800dba3bbb4f92254ac4c5ad69e4a1a17eade`
- 启动体验与 DX12 预算源码核对：仓库 `deliverables/rune-prototype/app/src/startup.rs` 含并行准备/首次显示即可用、`BusyCursorState` 忙碌光标状态机与 `IDC_APPSTARTING`/`Cursor::Progress`；`deliverables/rune-prototype/scripts/dx12/prepare.ps1` 将 `GENERAL_HEAP_CAPACITY` 改为 `65_536`，`.rune/crates/rune-gpu/src/dx12/descriptor_heap.rs` 第 25 行为 `pub const GENERAL_HEAP_CAPACITY: u32 = 65_536;`，`app/Cargo.toml` 依赖本地 `.rune/crates/rune`。
- 排除项核对：无 `node_modules/electron`、`electron-builder`、`scripts/read-backpressure.js`、开发/staging 残留（`D:\rune-b7-release\_node-prod` 不存在）；`.rune` 派生目录未入包；安装目录亦无 `.rune`。

---

## 2. 覆盖安装与备份

- 前置：owner 明窗 Host `node.exe` pid 2800（`...\Skylight\app\main.mjs --shell=auto`）已退出；仅保留既有 MCP proxy `node.exe` pid 33600（`dsh-desktop`），未杀/未动。安装目录旧 `VERSION sourceHead=9b85fdcd6dfa58da89a3f3297aaf4ba688289807`。
- 命令：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "D:\rune-b7-release\明窗 0.4.0 正式包\install.ps1" -Target "C:\Users\Administrator\AppData\Local\Programs\Skylight" -Force`
- 输出：`ok=true`、`version=0.4.0`、`files=1045`、`backup=C:\Users\Administrator\AppData\Local\Programs\Skylight.rune-backup-20261224-065922`、`shortcuts=[桌面\明窗.lnk, 开始菜单\明窗.lnk]`、`manifest=...\Skylight\install-manifest.json`。
- `install-manifest.json`：`installedAt=2026-12-24T06:59:29.6112609+08:00`、`sourcePackage=D:\rune-b7-release\明窗 0.4.0 正式包`、`backup=...Skylight.rune-backup-20261224-065922`、`files=1045`。

### 安装目录核对

- `VERSION`：`product=Skylight`、`version=0.4.0`、**`sourceHead=57fba4da6eaff3c4ae8d2a26182331cab33922e6`**、**`sourceDirty=False`**、`builtAt=2026-12-23T16:53:30.6648419+08:00`。
- 文件数：安装目录 1046 文件 = payload 1045 文件 + `install-manifest.json`；payload 全部 1045 文件逐一 SHA256 对比 **0 差异**。
- `明窗.exe` SHA256 = **`a5c4ac44f657ba723824c7b49621c7a356bbfe7a01d8db40a0eb1bb37bd1bb97`** = `b7-build.json` `exeSha256` = payload SHA；PE32+ `subsystem=2 (GUI)`。
- 安装后进程：无 `明窗.exe`、无 Host；仅原有 MCP proxy pid 33600 仍在（未操作）。

### 快捷方式核对

两处 `明窗.lnk` 均存在且指向同一目标：

| 路径 | TargetPath | WorkingDirectory | IconLocation | Description |
|---|---|---|---|---|
| `C:\Users\Administrator\Desktop\明窗.lnk` | `C:\Users\Administrator\AppData\Local\Programs\Skylight\明窗.exe` | `C:\Users\Administrator\AppData\Local\Programs\Skylight` | `...\Skylight\icon\icon.ico,0` | Skylight |
| `C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\明窗.lnk` | 同上 | 同上 | 同上 | Skylight |

### 备份核对

- 新备份 `C:\Users\Administrator\AppData\Local\Programs\Skylight.rune-backup-20261224-065922`：存在，1046 文件，`VERSION sourceHead=9b85fdcd6dfa58da89a3f3297aaf4ba688289807`，旧 `明窗.exe` SHA256 `f4a452fbd125f696941cbf1c3bb7f542694586f758794ee29fa0070363e59b38`。
- 备份总数 11 个（原 10 个不变 + 新增 `20261224-065922`）。

---

## 3. 未验与边界

- **未启动真实窗口、未截图**：item 164 的冷启动、热重开、忙碌光标、首次实际可见、会话确认不闪空页、超时与失败恢复，全部留给 owner 人肉验证。
- 前两次安装尝试因 owner 运行中的明窗 Host（pid 2800）锁定安装目录而报「访问被拒绝」，当时未杀进程、未反复重试；owner 关闭窗口后本次一次成功。未清理既有 10 个历史备份，也未删除 `D:\rune-b7-release` 正式包。
