# debug-d0 证据索引

- 任务：调试专项 D0（只读梳理 + OpenOCD 候选核查）。
- 基线：main `af059f405772152380c7365e3e400f03cfaa714c`（产品代码 `f1630e0252bc4f6054f33adf46f40b464a3259e3`）。
- 工作区：`.../orca/workspaces/dsh-io-workbench/debug-d0`；分支 `yanen-bohoon/debug-d0`。
- 正式输入：`deliverables/design-input/明窗嵌入式调试专项设计-v1.0.md` / `.pdf`（哈希见 `version-and-boundary.txt`）。

## 文件

| 文件 | 说明 |
|---|---|
| `runtime-surface.json` | 从生产模块直接导入的公开面：41 动作 / 15 事件 / 12 工具 / 内部动作 / shell-only 动作 / 驱动 / 能力 |
| `mcp-budget.json` | `JSON.stringify(TOOLS)` 11,791 B；守卫 12,288 B；余量 497 B；逐条描述；假设性 debug 工具增量 |
| `mcp-budget.md` | 预算口径与结论（12 KB 放不下第 13 个工具；正式设计不放宽） |
| `openocd-inventory.txt` | 候选 `openocd.exe` 路径/大小/SHA256/`--version`；U5 脚本/接口哈希；布局检查；副作用扫描 |
| `openocd-u5-scripts.txt` | U5 include 链、关键脚本哈希、`examine-end`/`reset-init`/`halted`/`gdb-flash-erase-start`/tpiu 原文 |
| `readonly-search.md` | 搜索范围、命中/未命中、未进入 `stable-install`、全 C 递归超时等限制 |
| `version-and-boundary.txt` | 分支/HEAD/冻结 main/产品 commit/design-input 哈希/未做事项 |
| `s3/` | v1.1 ESP32-S3 首验 S0 证据：RS receiver 构建、C 台架备份、发送机恢复、COM 监控、OpenOCD 脚本 |
| `sha256-manifest.txt` | 交付物 + design-input + 证据 + 脚本的 SHA256 清单（清单自身不列入） |

## 复跑脚本

- `scripts/debug-d0/mcp-budget.mjs`：只 import `host/mcp-face.js`，打印预算 JSON，不写文件。
- `scripts/debug-d0/openocd-inventory.sh <openocd-root> [--version]`：只读哈希/脚本/事件钩子；`--version` 只查版本，不连探针。

## 明确未做

- 未启动/连接稳定版 Host；未进入 `stable-install`；未连接探针/板/真实串口/SSH；未烧录；未安装/下载 OpenOCD；未改 PATH/注册表/驱动。
- 未运行 OpenOCD `init`/`examine`/`reset`/`halt`/`resume`/`read_memory`/`load`/`flash`；只运行了 `openocd --version`。
- 未复跑全量 `npm test`；引用既有阶段记录 + 本次源码导入核对。
- 未验证 U5A5 型号支持、attach 副作用、HLA/secure 模式、真实 probeId、Tcl RPC 帧格式、默认端口关闭。
