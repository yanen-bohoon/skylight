# B7 证据：入口切换与打包（item 134，正式替代准备）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`
开工 HEAD：`020707f`（B6 复核）；开工先合入 main `1ba8fb3`，合并提交 `bb6937e`；
B7 代码/脚本/证据在 `bb6937e` + 本批工作区改动上生成。
平台：Windows 10/11 + WSL2 工作区；Rune release 构建；隔离目录安装（`D:\rune-b7-install`）。
边界：不覆盖本机现有安装、不 push、不合并 main、不接真实硬件/串口/SSH/OpenOCD；构建只用
`--target-dir D:\rune-target`；正式包输出在 D 盘。

---

## 1. 结论与数字

| 项 | 结果 | 证据 |
|---|---|---|
| Rune release 构建 | 成功（`D:\rune-target`，既有 12 warning） | `cargo-build.txt` |
| Rust 单元测试 | **74 passed / 0 failed** | `cargo-test.txt` |
| 编码/架构守卫 | **37 passed / 0 failed** | `guards.txt` |
| B7 相关 Node 定向测试 | **157 passed / 0 failed**（manifest、shell、host 入口/锁/隔离、serial-cli、ensure-electron） | `node-tests-b7.txt` |
| 正式包 | **1045 文件 / 181,583,900 B**，`明窗.exe` SHA-256 `12c658f5d4a56042ab52837d26cf9a1b650d6a970e8ac13e9f391c2b9193958b` | `package-build.json`、`package-manifest.json` |
| 隔离安装 E2E | **87/87 checks passed** | `b7-e2e.json` |
| 安装目录文件清单 | 1042 文件（payload 1041 + `install-manifest.json`），逐文件 SHA-256 | `install-file-list.txt` |
| 启动界面 | Rune 窗口（1296×828 截图含 DWM 边；内容 1280×820），`HOST 已连接` | `install-start.png`、`startup.json` |
| 随包 Host | `<安装目录>\runtime\node.exe <安装目录>\app\main.mjs --shell=never` | `startup.json` |
| MCP stdio | initialize / tools/list（**17** 工具）/ `serial_status` → `ok:true` | `mcp-stdio.jsonl` |
| CLI | `serial-cli.mjs status` → `{"ok":true,...}` | `cli-status.log` |
| 原生 ABI（Node ABI 137） | serialport 13.0.0 / bindings-cpp 13.0.0 / koffi 3.4.0 / ssh2 1.17.0 / ws 8.23.1；`cpu-features`、`sshcrypto.node` 原生件随包并加载；`electron` 不可解析 | `native-abi.json` |
| 既有数据读取 | 隔离存储根预置日志会话 + SSH 档案；Rune 历史对话框与 Host RPC 均读到；预置文件运行前后逐字节一致 | `history-existing-data.png`、`history-rpc.json`、`existing-data-{before,after}.json` |
| 卸载 | 安装目录与桌面/开始菜单快捷方式移除；用户数据保留 | `uninstall.json` |
| 回滚 | 旧版本树整体备份 → 回滚恢复旧树并消费备份 | `rollback.json` |

E2E 复跑命令（Windows PowerShell）：

```powershell
# 1) 正式构建 + 组装包（默认输出 D:\rune-b7-release\明窗 0.4.0 正式包）
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-build-release.ps1

# 2) 隔离安装/启动/MCP/CLI/ABI/既有数据/卸载/回滚
powershell -NoProfile -ExecutionPolicy Bypass -File `
  deliverables\rune-prototype\scripts\b7-e2e.ps1

# 3) Rust 与守卫
Set-Location deliverables\rune-prototype\app
cargo build --release --target-dir D:\rune-target
cargo test --target-dir D:\rune-target
Set-Location ..\..\..
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
```

---

## 2. 入口切换（代码）

- `package.json`：`main` 从 `shell/main.mjs` 改为 `app/main.mjs`；`start` 改为
  `cargo run --manifest-path deliverables/rune-prototype/app/Cargo.toml --target-dir D:/rune-target`
  （开发期直开 Rune）；删除 `dev`/`prestart`/`predev`、`pack:win`/`dist:win`、`build`
  （electron-builder）段与 `electron-builder` devDependency；`exports` 去掉 `./client`；
  `files` 改为 `app`、`host`、`mcp`、`scripts/serial-cli.mjs`、`locale/*.json`、`docs`、`icon.svg`。
- Host 入口不再静态 import 壳：`app/main.mjs` 改用新模块 `app/window-show.mjs`；
  `shell/main.mjs` 只 re-export `createWindowShow`/`SHELL_FAILED_CODE`，既有 import 面与
  `--shell=auto` 行为保持不变（`test/shell-launch.test.mjs`、`test/shell-window-show.test.mjs` 通过）。
- `test/manifest.test.mjs` 更新为 B7 冻结的打包契约，并新增“脚本/文件不得回流 Electron”断言。
- 安装产物不含 `shell/`、`client.js`、`client-src/`、`node_modules/electron`、
  `node_modules/electron-builder`、`scripts/build-client.mjs`；`electron.exe` 递归扫描为 0。
  E2E 对包与安装目录都逐项断言。

## 3. 正式包与安装/卸载/回滚

- 包布局：`payload\`（`明窗.exe`、`runtime\node.exe`+`LICENSE`、`app/`、`host/`、`mcp/`、
  `scripts/serial-cli.mjs`、生产 `node_modules`、`icon/`、`package.json`、`VERSION`）+
  包级 `install.ps1` / `uninstall.ps1` / `rollback.ps1` / `README-安装与回滚.md` +
  `package-manifest.json`（逐文件 SHA-256）。
- 生产 `node_modules` 用隔离 staging 的 `npm ci --omit=dev` 生成（锁文件口径），依赖安装脚本
  保留以构建 `cpu-features`/`sshcrypto` 原生件；仓库自身的 `postinstall`（Electron 准备）在
  staging package.json 中移除，不进入安装产物。
- 随包 Node：官方 v24.15.0 win-x64（`node.exe` SHA-256 `3331e1ff…`、`LICENSE` SHA-256
  `8efdacdc…`，与 §6.5 记录一致，构建脚本逐次校验）。
- 安装器：目标非空且未加 `-Force` 时**拒绝**（不覆盖现有安装）；`-Force` 时先把旧目录整体
  移到 `<目标>.rune-backup-<时间戳>`；创建桌面/开始菜单 `.lnk` 并写 `install-manifest.json`。
  本次 E2E 只安装到 `D:\rune-b7-install\明窗 安装验证`，快捷方式放在隔离目录。
- 卸载：按 manifest 删除安装目录与记录的快捷方式，**不删用户数据**（`home-history` 预置文件
  在卸载后仍存在）。
- 回滚：E2E 用带 `old-version.txt` 的“旧版树”模拟既有安装，`-Force` 安装后旧树在备份目录；
  `rollback.ps1` 恢复旧树、删除新版树与备份。

## 4. 设置/窗口状态（最小迁移结论）

- **Host 数据原地读取，无迁移、无改写**：SSH 档案、日志/归档、审计都在既有存储根
  （`%LOCALAPPDATA%\skylight` 或 `SKYLIGHT_HOME`），Rune 通过同一 Host 读取。E2E 在隔离
  存储根预置 `ssh/ssh-profiles.json` 与 `logs/770a5f097cd8e61e/seed-history/`，Rune 历史对话框
  显示 `seed-history` 并读出 `RX seeded boot` / `TX seeded hello`，Host RPC `logs.sessions` /
  `ssh.profiles.list` 同时返回；预置文件运行前后 SHA-256 完全一致（`existing-data-*.json`）。
- **旧 Electron 渲染层数据不导入、不删除**：`%APPDATA%\Skylight`（localStorage 里的会话历史/
  设备/SSH 草稿/设置）不在 Rune/Host 的读取路径上，安装/启动/卸载/回滚都不触碰它，便于回滚；
  代码审计未发现 `APPDATA`/Electron userData 引用。
- **窗口状态**：旧 Electron 壳没有持久化窗口几何（无 `getBounds/setBounds`）；Rune 固定
  1280×820 启动、不写窗口状态，因此没有可迁移的窗口状态，也没有生成新的持久化文件。

## 5. 驱动方式与边界（如实）

- 真实 release `明窗.exe` 通过正常入口启动（无 `SKYLIGHT_SOURCE`、无 `--scene`、无 `--instance`），
  Host 由随包 `runtime\node.exe` 拉起；关窗后自有 Host 退出。
- MCP/CLI 在已启动 Host 上验证（与 B1 同口径）；MCP `tools/list` 为 **17** 工具——main
  `1ba8fb3` 的 v1.3 冻结包含 12 个基础工具 + 5 个 debug 工具（B1 记录 12 是 debug 工具合入前）。
- 历史对话框由 Rune `--window-script` 按控件 key 驱动（测试工具，不是产品开关）；截图通过
  Windows 屏幕捕获，窗口完整在屏。
- 未接真实硬件/串口/SSH/OpenOCD；E2E 的 Host 无会话、无硬件动作；未使用 Electron 产物替代
  Rune 验收，未运行真实 Agent CLI。
- `npm start` 走 `cargo run`（debug 构建，开发期用），不是正式安装产物；正式启动以安装目录
  `明窗.exe` 为准。
- 未执行：全量 `npm test`（B8）、`logs.prune`/`ssh.archive.now` 控件点击（B6 已说明）、真实
  安装覆盖本机、push、合并 main、签名/公证、性能实验。

## 6. 文件

```
b7-e2e.json / startup.json / mcp-stdio.jsonl / mcp-stdio.err.log / cli-status.log / native-abi.json
install-start.png / history-existing-data.png
history-rpc.json / existing-data-before.json / existing-data-after.json
install-file-list.txt / package-manifest.json / package-build.json
uninstall.json / rollback.json
cargo-test.txt / cargo-build.txt / guards.txt / node-tests-b7.txt
```

`b7-e2e.json` 保存 87 个 check、每步原始结果与失败列表（本次为空）；`install-file-list.txt` 是
隔离安装目录的逐文件大小/SHA-256；`package-manifest.json` 是包级（含 payload 与安装脚本）清单。
证据按 §6.6 口径只留 `rune-recon` 分支，不随合入 main。
