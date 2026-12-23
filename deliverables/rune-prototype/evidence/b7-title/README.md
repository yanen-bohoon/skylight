# B7-title 证据：正式包窗口标题收尾（`Skylight Prototype` → `Skylight`）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`；开工 HEAD：`9a59a2a`（品牌替换，工作区干净）。
平台：Windows 10.0.19044 x64 + WSL2 工作区；Rust `cargo 1.100.1`；Windows Node.js v24.15.0；
显示 1920×1080 @ 96 DPI（100%）。构建只用 `--target-dir D:\rune-target`。
边界：不 push、不合 main、不覆盖本机现有安装（未安装正式包）；不接真实硬件/串口/SSH/OpenOCD；
无性能实验；只改窗口标题与测试脚本默认值，不改布局/交互/品牌。

---

## 1. 结论与数字

| 项 | 结果 | 证据 |
|---|---|---|
| 窗口标题 | 正常入口 `AppSpec::new` 由 `Skylight Prototype` 改为 **`Skylight`** | `../../app/src/main.rs:621` |
| 标题读取 | Win32 `GetWindowText` / `Get-Process.MainWindowTitle` 实测为 `Skylight`；`tasklist /v` 同值 | `window-title.json`、`package-title-proof.png` |
| 脚本同步 | 6 个脚本的硬编码/默认标题改为 `Skylight`；B7 E2E 的窗口查找同步 | 见 §2 |
| Rust 单测 | **75 passed / 0 failed** | `cargo-test.txt` |
| 调试构建 | exit 0；既有 12 warning（无新增） | `cargo-build.txt` |
| 编码/架构守卫 | **37 passed / 0 failed** | `guards.txt` |
| B7 包级 E2E | **87/87 checks passed**（新标题下重新跑） | `e2e/b7-e2e.json`、`e2e.log` |
| 正式包重建 | **1045 文件 / 181,588,508 B**；`明窗.exe` SHA-256 `e03e2752…1d04e30f7` | `package-build.json`、`package-manifest.json`、`package-build.log` |
| 包内启动 | 正常入口启动随包 Rune，窗口显示 `明窗 Skylight` + `HOST 已连接` | `package-window.png`、`package-title-proof.png` |

复跑命令（Windows PowerShell / WSL）：

```powershell
# 构建/测试/守卫
Set-Location deliverables\rune-prototype\app
cargo test  --target-dir D:\rune-target
cargo build --target-dir D:\rune-target
Set-Location ..\..\..
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs

# 正式包 + 包级 E2E（E2E 会自行隔离安装到 D:\rune-b7-install）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-build-release.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-e2e.ps1 `
  -EvidenceOut deliverables\rune-prototype\evidence\b7-title\e2e

# 包内启动与标题取证（1:1 窗口截图，脚本置顶后捕获）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-brand-shot.ps1 `
  -Exe 'D:\rune-b7-release\明窗 0.4.0 正式包\payload\明窗.exe' -WaitMs 9000 `
  -HomeDir D:\rune-b7-title-home `
  -Out deliverables\rune-prototype\evidence\b7-title\package-window.png
```

---

## 2. 改动

- `app/src/main.rs:621`：`AppSpec::new("Skylight Prototype", …)` → `AppSpec::new("Skylight", …)`。
  Rune 使用自绘标题栏，产品界面不渲染该字符串；它决定 Win32 窗口文本、任务栏/窗口列表中的标题，
  因此必须改在 `AppSpec`，而非界面文案。
- 脚本默认值/窗口查找同步为 `Skylight`：
  - `scripts/b1-release-e2e.ps1`：`$WindowTitle = 'Skylight'`；
  - `scripts/b2-window-e2e.ps1`：`$WindowTitle = 'Skylight'`；
  - `scripts/b6-shot.ps1`：`$Title = 'Skylight'`；
  - `scripts/b7-brand-shot.ps1`：`$WindowTitle = 'Skylight'`；
  - `scripts/b7-e2e.ps1`：`[B7E2EWin]::Find([uint32]$runePid, 'Skylight')`；
  - `scripts/capture-live-window.ps1`：`$WindowTitle = 'Skylight'`。
- 未改：品牌行、host 状态胶囊、布局、尺寸（1280×820 / 窗口 1296×828）、Host/MCP/CLI、
  `package.json`、安装/卸载/回滚脚本。仓库内已无产品/脚本级 `Skylight Prototype` 引用
  （报告 §1.4 的历史截图说明除外）。

---

## 3. 标题取证

Rune 的自绘标题栏不显示系统窗口标题，因此不能从界面文字直接读出；取证改为同时读取 Win32
窗口文本并在同一画面留证：

- `window-title.json`：`windowTitle = "Skylight"`、`expectedTitle = "Skylight"`、pid 32248、
  exe `D:\rune-b7-release\明窗 0.4.0 正式包\payload\明窗.exe`、窗口矩形 312,126 / 1296×828、
  采集时间 `2026-12-21T16:28:02+08:00`。
- `package-title-proof.png`：正式包正常入口窗口（`明窗 Skylight` + `HOST 已连接`）与
  PowerShell 取证控制台同屏。控制台显示：
  - `MainWindowTitle: Skylight`（`Get-Process` 经 Win32 `GetWindowText` 读取）；
  - `tasklist /v /fo list` 输出 `映像名称: 明窗.exe`、`PID: 32248`、`窗口标题 : Skylight`。
- `package-title-console.png`：上述控制台的单独 1:1 截图（600×380）。
- `package-window.png`：同一正式包启动窗口的纯窗口截图（1:1，1296×828，含 DWM 边）。
- 任务栏分组按钮的可见文本在此环境回退为 exe 名 `明窗`；窗口预览/悬浮提示在远程桌面 +
  常驻置顶窗口下无法稳定唤出，故未把任务栏悬浮截图作为证据。窗口标题本身已由上述两条独立
  Win32 读取证明，正式包不再包含 `Prototype` 尾巴。

---

## 4. 构建、守卫与包级 E2E

- `cargo test --target-dir D:\rune-target`：75 passed / 0 failed（与品牌提交相同的 75 条）。
- `cargo build --target-dir D:\rune-target`：exit 0，既有 12 条 warning，无新增。
- 编码+架构守卫（Windows Node v24.15.0）：37 passed / 0 failed，含
  “被跟踪文本文件以 LF 入库”“文本文件全部钉住 `text eol=lf`”等。
- `b7-build-release.ps1`：release 构建 + `npm ci --omit=dev` 暂存 + 随包 Node v24.15.0；
  包 `D:\rune-b7-release\明窗 0.4.0 正式包`，1045 文件 / 181,588,508 B；
  `payload\明窗.exe` SHA-256 `e03e27524fbbbdc07e2de201a6497fe97313fa3ee9c341717d2e1541d04e30f7`；
  `runtime\node.exe` SHA-256 仍为 `3331e1ff…b4a5`，生产 `node_modules` 19 个顶层包。
  构建时改动尚未提交，`package-build.json` 如实记录 `sourceHead=9a59a2a`、`sourceDirty=true`。
- `b7-e2e.ps1` 在新标题下复跑：**87/87 checks passed**，含包清单逐文件 SHA-256、隔离安装
  （1042 文件）、随包 Node 启动、MCP 17 工具、CLI、原生 ABI、既有数据原地读取、卸载保留数据、
  回滚恢复旧树（`e2e/b7-e2e.json`、`e2e.log`）。E2E 的窗口截图检查依赖新标题 `Skylight`
  查找窗口，标题不符会直接失败；`e2e/install-start.png` 为安装后启动画面。
- 隔离安装目录 `D:\rune-b7-install` 与标题取证用隔离 Home `D:\rune-b7-title-home` 用完即删；
  未覆盖本机现有安装，正式包未在本机安装。

---

## 5. 文件索引

```
README.md                    本文件
window-title.json            标题/进程/窗口矩形取证
package-title-proof.png      正式包窗口 + PowerShell 标题取证控制台（1:1）
package-title-console.png    标题取证控制台单独截图
package-window.png           正式包正常入口窗口截图
cargo-test.txt               75/75
cargo-build.txt              exit 0，既有 12 warning
guards.txt                   37/37
package-build.log            正式包构建日志
package-build.json           包路径/文件数/字节数/哈希/源码 HEAD
package-manifest.json        包内逐文件 SHA-256
e2e/b7-e2e.json              B7 包级 E2E 87/87 原件
e2e/install-start.png        隔离安装后启动截图
e2e/                          E2E 其余原件（startup/MCP/ABI/卸载/回滚等）
e2e.log                      E2E 控制台输出
```

按报告 §6.6，`evidence/**` 仅留 `rune-recon` 分支，不随合入 main；正式包本体在
`D:\rune-b7-release`，不入库。

---

## 6. 清理项（owner 交付前自清口径）

- 已删除标题取证过程中的临时 PowerShell 脚本（`%TEMP%\b7-title-*.ps1`）与探索性截图
  （全屏、Alt+Tab、任务栏悬浮），后者含用户桌面内容，未保留。
- 已删除 `/tmp` 下的截图裁剪中间件。
- 已删除隔离目录 `D:\rune-b7-title-home`（标题取证）与 `D:\rune-b7-install`（E2E 安装树）。
- 未做按时间备份/归档；未遗留 `明窗`/`rune-skylight-prototype` 进程。
- 保留：`D:\rune-b7-release\明窗 0.4.0 正式包`（任务要求的正式包输出）、本证据目录、
  共享构建缓存 `D:\rune-target`（构建脚本规定使用，不属本次临时产物）。
