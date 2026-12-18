# D0 只读检索清单（OpenOCD 候选与调试入口）

生成时间：2026-12-18（UTC）。所有路径均为只读访问；未安装、未下载、未修改系统或仓库产品代码。

## 1. 仓库内

检索根：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`（af059f4 工作区）。

```sh
grep -ril --exclude-dir=node_modules --exclude-dir=.git -E 'openocd|xpack|stm32u5|u5a5' .
find . -maxdepth 2 -iname '*openocd*' -o -iname '*xpack*'
grep -rn --include='*.mjs' --include='*.js' -E 'debug\.(probes|open|close|state|registers|halt|resume|reset|load|plan|memory)|ACTION_NAMES\.DEBUG' host mcp app shell client-src test scripts
```

结果：

- 命中的 `openocd/xpack/u5a5` 只出现在文档、设计稿与测试字符串（`deliverables/**`、`docs/architecture/**`、`host/device-service.js` 的注释、`test/device-model.test.mjs` 的 `NUCLEO-U5A5` 非 COM 断言）；仓库内**没有** OpenOCD 可执行文件、压缩包、构建脚本或 `vendor/openocd` 目录。
- `debug.*` 动作名、`ACTION_NAMES.DEBUG`、`debug-session`、`openocd-rpc`、`probe-catalog` 在 `host/ mcp/ app/ shell/ client-src/ test/ scripts/` 中**无生产实现**；只有 `scripts/runtime-perf/` 与 `scripts/runtime-main-retest/` 里的 CDP `debug.close()`（Chrome DevTools 协议，不是调试模块）。
- `deliverables/design-input/` 是本次新到的正式设计（md/pdf），不是 OpenOCD 候选包。

## 2. 工作区与下载目录

只读检索（未进入 `stable-install`）：

```sh
find <dir> -path '*/node_modules' -prune -o \( -iname '*openocd*' -o -iname '*xpack*' \) -print
```

覆盖目录：

| 目录 | 结果 |
|---|---|
| `.../dsh-io-workbench/seasnake` | 无 |
| `.../dsh-io-workbench/packaging` | 无（仅 `node_modules/app-builder-lib` 里 `linuxPackager` 的字母串误命中 `xpack`，不是 OpenOCD） |
| `.../dsh-io-workbench/wrasse` | 无 |
| `/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench` | 无 |
| `/mnt/c/Users/Administrator/Downloads` | 无（只有 HZ-DR1 原理图/PDF 等） |
| `/mnt/c/Users/Administrator/orca`（排除 stable-install） | 无 OpenOCD 文件；`xpack` 仅命中文档/`linuxPackager` 字母串 |
| `/home/yanen` | 无 |

**未检索**：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/stable-install`（红线：不进入稳定版工作区）。如果候选只存在于该工作区，需要稳定线另行提供路径。

## 3. Windows 常见安装/缓存位置

只读 `find` / `dir /s /b` / `where /r`：

| 位置 | 结果 |
|---|---|
| `C:\Users\Administrator\AppData\Local`、`Roaming` | 无 `openocd.exe`/压缩包；有 STM32Cube 的 bundles（`programmer`、`stlink-gdbserver`、`gnu-gdb-for-stm32` 等），未发现 OpenOCD |
| `C:\Users\Administrator\AppData\Roaming\Code\CachedExtensionVSIXs\stmicroelectronics.stm32cube-ide-debug-openocd-gdbserver-0.18.0` | VS Code 扩展 VSIX（2,122,631 B，Zip）；`unzip -l` 只有 `extension/out/openOCDDebugProvider.js`、`extension/resources/stm32_st_board.cfg` 等 43 个条目，**不含 OpenOCD 二进制或 scripts 树** |
| `C:\Users\Administrator\.vscode\extensions\stmicroelectronics.stm32cube-ide-debug-openocd-gdbserver-0.18.0` | 已安装扩展；`out/openOCDDebugProvider.js` 只是调试配置提供器，`resources/stm32_st_board.cfg` 是板级片段；无 OpenOCD 可执行文件 |
| `C:\Users\Administrator\.vscode\extensions\marus25.cortex-debug-1.12.1` | 仅 `support/openocd-helpers.tcl` 辅助脚本，无 OpenOCD 二进制 |
| `C:\Program Files`、`C:\Program Files (x86)`、`C:\ProgramData` | 未发现 `openocd.exe`；`Program Files` 的 `where /r` 返回语法错误（路径含空格），未得到有效否定证据，但 `find` 已覆盖该目录 |
| `C:\Users\Administrator\AppData\Local\Microsoft\WinGet` | 无 OpenOCD 包/压缩包 |
| `C:\ST` | 不存在 |
| `C:\Windows` / WSL `/usr`、`/usr/local`、`/opt` | 无 `openocd`（`which openocd` 为空） |

## 4. 实际找到的候选

```text
C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe
```

- 4,131,328 B；SHA256 `46ffe44c6121154e5ec69dce81f805c98c4006ba3c04ca2c94530b640d14d878`
- `--version`：`Open On-Chip Debugger v0.12.0-esp32-20240318 (2024-03-18-18:26)`，`Licensed under GNU GPL v2`
- 来源标识：ESP-IDF v5.2.2 工具目录（`C:\Espressif`）；二进制内嵌构建路径 `/builds/idf/openocd-esp32/_build/...`
- 这是 **ESP-IDF 的 openocd-esp32 构建**，不是旧稿/owner 决策里的 xpack OpenOCD 0.12.0-7。

## 5. 搜索限制与否定证据

- 全 `C:\` 递归 `where /r C:\ openocd.exe` 在 120 s 内未完成（退出 143，已终止）；因此不能把“全盘没有”作为结论。已完成的定向检索均未发现第二个 OpenOCD 可执行文件/压缩包。
- 未访问网络、未下载、未解压任何 OpenOCD 包、未运行安装器、未改 PATH/注册表/驱动。
- 未连接探针/目标，未执行任何会枚举 USB 或写设备的 OpenOCD 命令；只执行了 `openocd --version`（在连接任何探针前退出）。
