# B1 证据：生产 Host 生命周期 + 随包 Node 运行时

日期：2026-12-19　构建 target：`D:\rune-target`　运行时决策：随包官方 Node.js LTS `node.exe`。

## 结论

- Rune 正常入口（无 `SKYLIGHT_SOURCE`、无 `--scene`）在隔离发布目录中以随包
  `runtime\node.exe` 拉起 `app\main.mjs --shell=never`，界面 `HOST 已连接`；关窗后自有 Host 退出。
- PATH 仅 `C:\Windows\System32;C:\Windows`（无系统 Node），安装目录与数据目录均为中文+空格路径。
- Host 单实例（第二个 Host exit 2 / `EADDRINUSE`）、Rune 附着不另起 Host、关 Rune 不动附着 Host。
- MCP stdio：initialize、tools/list（12 工具）、tools/call `serial_status` → `ok:true`。
- CLI：`scripts/serial-cli.mjs status` → `{"ok":true,"action":"status","sessions":[]}`。
- 原生模块在随包 Node（ABI 137）下实际加载：serialport 13.0.0 的 `@serialport/bindings-cpp`
  win32-x64 `.node`、koffi 3.4.0、ssh2 1.17.0 `sshcrypto.node`、cpu-features；`electron` 不可解析，
  `app/`、`host/`、`mcp/` 无静态 electron import（仅 `shell/main.mjs` 的 `createElectronShell` 内动态
  `import('electron')`，`--shell=never` 不进入）。
- 缺 `runtime\node.exe` 时：不产生 discovery，界面红条明确提示缺失绝对路径与不依赖 PATH/开发机 Node。
- `cargo test`：43 passed / 0 failed；编码+架构守卫：37 passed / 0 failed。

## 文件

| 文件 | 说明 |
|---|---|
| `spawn.json` / `spawn.png` | debug 构建正常入口拉起隔离 Host（`HOST 已连接`）与元素树 |
| `attach.json` / `attach.png` | debug 构建附着既有隔离 Host（不另起）与元素树 |
| `stop-host.ps1` | 隔离测试清理用 `host.shutdown` 脚本 |
| `cargo-test.txt` | `cargo test --target-dir D:\rune-target` 输出（43/43） |
| `guards.txt` | `test/encoding.test.mjs` + `test/architecture.test.mjs`（37/37） |
| `npm-test.txt` | 全量 `node --test --test-isolation=none "test/*.test.mjs"`：1882 tests / 1873 pass / 5 fail / 4 skipped；其中 4 条为合并树既有红（`merge-prep/tests/merge-npm-test.txt` 同名），另 1 条 Electron 冒烟在整套连跑中超时 |
| `shell-smoke-alone.txt` | `test/shell-smoke.test.mjs` 单独复跑 1/1 通过（Electron 44.12.2 真开窗标题 Skylight）；证明整套连跑的冒烟失败为瞬时环境超时，非 B1 改动引入 |
| `release-exe-sha256.txt` | release exe SHA-256 |
| `release/release-e2e.json` | `b1-release-e2e.ps1` 结构化结果（`Pass: true`） |
| `release/release-spawn.png` | release 正常入口拉起随包 Node Host，顶部 `HOST 已连接` |
| `release/release-attach.png` | release 附着既有 Host，顶部 `HOST 已连接` |
| `release/release-missing-runtime.png` | 缺随包运行时：红条报 `runtime\node.exe` 缺失、不依赖 PATH |
| `release/runtime-identity.txt` | Node 版本、官方 zip/node.exe/LICENSE 的 SHA-256、Authenticode、ABI |
| `release/native-abi.json` | 随包 Node 下实际加载的原生模块与版本、`electron: absent` |
| `release/electron-imports.txt` | Host/MCP 无静态 electron import；仅 shell 动态 import 注记 |
| `release/mcp-stdio.jsonl` | MCP stdio 三请求响应（initialize/tools/list/serial_status） |
| `release/mcp-stdio.err.log`、`cli-status.log` | MCP stderr、CLI status 输出 |
| `release/attach-host.err.log`、`second-host.err.log` | 外部 Host 日志；第二实例 `EADDRINUSE` 日志 |

## 复跑

```powershell
# 构建
Set-Location deliverables\rune-prototype\app
cargo build --release --target-dir D:\rune-target
cargo test --target-dir D:\rune-target

# 隔离发布目录布局（GUID 目录名用实际目录替代）：
#   <install>\明窗.exe
#   <install>\runtime\node.exe + LICENSE   （官方 node-v24.15.0-win-x64.zip 解出）
#   <install>\app\ host\ shell\ mcp\ package.json
#   <install>\scripts\serial-cli.mjs + build-client.mjs
#   <install>\node_modules\<生产依赖>（npm ls --omit=dev --all --parseable）
# 注：Host 入口静态导入 shell/main.mjs → dev-hot-reload.mjs → scripts/build-client.mjs；
#     package.json 的 build.files 已包含 scripts/build-client.mjs，B7 打包必须保留。
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b1-release-e2e.ps1 `
  -Exe 'D:\rune-b1-release\明窗 发布验证\明窗.exe' `
  -Node 'D:\rune-b1-release\明窗 发布验证\runtime\node.exe' `
  -Install 'D:\rune-b1-release\明窗 发布验证' `
  -WorkRoot 'D:\rune-b1-release\明窗 发布验证\验证 数据'

# 守卫
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
```

## 实际测试目录与清理

- 测试期隔离目录：`D:\rune-b1-release\明窗 发布验证`（不随仓库入库）；测试数据在其 `验证 数据\`。
- 所有测试 Host 均已退出；未触碰默认 `%LOCALAPPDATA%\skylight` 与系统安装的 Node。
