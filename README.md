<p align="center">
  <img src="icon.svg" width="84" alt="Skylight icon">
</p>

<h1 align="center">明窗 Skylight</h1>

<p align="center">
  <b>Every device operation, in plain sight.</b><br>
  可观测、可中断、可回放、可接管的嵌入式设备与硬件调试 MCP 工作台。
</p>

明窗（Skylight，`@local/skylight` v0.5.0）面向嵌入式开发与 AI Agent 协同场景，将串口、SSH 终端、固件烧录与 OpenOCD 硬件调试收口到单一独立 Host 中：人类桌面端与 Agent 共享同一组设备会话、同一条字节流与同一份持久记录，所有操作按项目作用域隔离并保留可回放证据。

## 核心能力

- **Serial 串口工作台**：只读端口枚举、多会话并发与强稳定身份（PnP ID / 序列号）绑定；设备断线或跨 COM 口迁移时自动重连并保留会话；支持 ESP-IDF 日志解析、有界环形缓冲、原始 RX 字节流（`raw.bin`）分页读取、事件/关键字等待（`serial_wait`）与跨周期设备时间线（`DeviceTimeline`）。
- **SSH 共享终端**：持久 SSH PTY 会话，桌面端与 `@xterm/headless` 镜像同一份远端输出；支持人机输入仲裁（人工键盘输入优先接管）、托管密钥与主机密钥 TOFU 校验、有界屏幕快照与转录归档，以及 Host 侧 Agent 命令守卫（A/B/C 分级拦截与审计；不含本地 shell / ConPTY 路径）。
- **固件烧录（`serial_flash`）**：复用共享串口会话并通过独占挂起窗口执行 ESP32 BIN / ELF 烧录（`probe` / `plan` / `flash` / `erase` / `reset` / `history`）；内置文件 SHA-256 校验、ELF 分区表与构建配置解析及 `esptool elf2image` 离线转换、独立硬复位与启动日志捕获，结果持久化为四轴 `FlashRecord`。
- **OpenOCD 硬件调试与人机接管**：提供独立五工具调试面（`debug_session` / `debug_inspect` / `debug_control` / `debug_trace` / `debug_experiment`），默认关闭真实硬件调试门以防误触；支持只读探针枚举、预算化停机快照采集、硬件断点/观察点管理及声明式串口事件追踪与实验；桌面壳通过专用 `shell.debug.takeover` 能力实现本机人工主动接管（暂停、单步、临时断点、运行至断点、交还并清理临时断点）。
- **持久会话与轮次时间线**：按「项目 + 可信对象」维护默认会话与多主题持久会话（`persistent-sessions.json` 快照 + `.journal` 增量日志），支持稳定快照游标分页与按 `roundId` 懒加载单轮时间线；原始归档裁剪仅记录缺口（gap）而不丢失轮次摘要。
- **MCP 接入与本地 CLI**：内置 17 个 MCP 工具，同时提供 Host 直连 `POST /mcp` 与 stdio 代理（`mcp/proxy.mjs`）；工具调用统一要求显式 `project` 参数并换取项目级令牌，主机未运行时代理最多自动拉起一次；另提供本地 CLI `scripts/serial-cli.mjs`。
- **Rune 原生桌面壳**：基于 Rust + Rune 的 Windows 原生桌面客户端（`deliverables/rune-prototype/app`），无 Electron / 浏览器内核依赖；发布构建为独立 GUI 可执行文件 `明窗.exe`，直接订阅 Host `/events` 与通道流，支持浅色/深色/跟随系统主题与打包安装/回滚脚本。

## 架构与目录

Skylight 采用三进程协同架构：

1. **独立 Host（`app/main.mjs` + `host/`）**：唯一持有串口句柄、SSH 连接、烧录独占窗口、OpenOCD 子进程与持久归档；通过命名管道锁防双开，监听本机回环临时端口提供 `/health`、`/rpc`、`/mcp`、`/events`、`/client/register`、`/client/revoke` 及流通道。
2. **MCP stdio 代理（`mcp/proxy.mjs`）**：面向支持 MCP stdio 的客户端暴露与主机同源的 17 个工具，负责项目级令牌注册/注销与按需拉起 Host。
3. **Rune 原生桌面壳（`deliverables/rune-prototype/app`）**：消费 Host 事件流与只读/人工控制面，提供多会话观测、终端交互、历史回放与调试接管界面。

```text
.
├── app/                         独立 Host 组合根、锁与发现文件、迁移与启动入口
├── host/                        串口/SSH/烧录/OpenOCD 调试/持久会话/MCP 面/审计核心模块
│   └── drivers/                 Host 驱动与壳专用能力（如 shell.debug.takeover）
├── mcp/                         MCP stdio 代理（proxy.mjs）与 Host HTTP 客户端
├── deliverables/rune-prototype/ Rune 原生桌面壳（Rust app/ 与打包/安装脚本 scripts/）
├── docs/                        产品文档（MCP-TOOLS.md 及界面示意资源）
├── locale/                      桌面应用元数据（zh.json / en.json，含 meta.title 与 meta.description）
├── demo/agent-loop/             无需硬件的隔离沙箱 Agent Loop 演示与 HTML 报告生成
├── scripts/                     本地 CLI（serial-cli.mjs）、CI 门禁、安全扫描与性能基线脚本
├── specs/                       调试五工具行为定义参考
└── test/                        Node 原生测试套件（单元、RPC/MCP、生命周期、安全与治理守卫）
```

## MCP 接入

完整工具参数、返回字段与错误码详见 [docs/MCP-TOOLS.md](docs/MCP-TOOLS.md)。

| 类别 | 工具（共 17 个） |
|---|---|
| 串口与会话 | `serial_status`, `serial_list`, `serial_open`, `serial_write`, `serial_read`, `serial_close`, `serial_wait`, `serial_raw_read` |
| SSH 终端 | `ssh_open`, `ssh_exec`, `ssh_close` |
| 固件烧录 | `serial_flash` |
| 硬件调试 | `debug_session`, `debug_inspect`, `debug_control`, `debug_trace`, `debug_experiment` |

在 MCP 客户端中以 stdio 方式配置 `mcp/proxy.mjs`（可选通过 `--allow-project` 或 `SKYLIGHT_ALLOWED_PROJECTS` 限制允许访问的项目键）：

```json
{
  "mcpServers": {
    "skylight": {
      "command": "node",
      "args": ["<repo-path>/mcp/proxy.mjs"]
    }
  }
}
```

## 快速开始

### 运行环境

- **主要支持平台**：Windows 10/11 x64
- **Node.js**：24.x（用于独立 Host、MCP 代理、CLI 与测试门禁）
- **Rust MSVC 工具链**（可选，仅构建或运行 Rune 原生桌面壳时需要）

### 安装与启动

```powershell
# 1. 安装 Node 依赖
npm ci

# 2. 单独启动后台 Host（不自动拉起桌面壳）
node app/main.mjs --shell=never

# 3. 启动 MCP stdio 代理（Host 未运行时按 --shell=auto 最多拉起一次）
node mcp/proxy.mjs

# 4. 通过本地 CLI 查看 Host 状态
node scripts/serial-cli.mjs host status

# 5. 无硬件运行隔离沙箱 Agent Loop 演示
npm run demo:agent-loop
```

### Rune 原生桌面壳与 Windows 打包

首次本地构建 Rune 桌面壳前，需先准备固定提交的 Rune 依赖（详见 [deliverables/rune-prototype/app/README.md](deliverables/rune-prototype/app/README.md)），然后运行：

```powershell
# 运行 Rune 桌面壳（cargo run）
npm start

# 运行 Rune Rust 单元测试
cargo test --manifest-path deliverables/rune-prototype/app/Cargo.toml

# 从 CI 下载并校验 Windows 正式包 / 或本地构建 Windows 发布包
npm run package:win -- --commit <40-char-sha>
npm run package:win:local

# 校验发布包资源完整性
npm run validate:release -- --from-build-json <b7-build.json> --repo . --expected-head <sha>
```

## 常用测试与门禁

```powershell
# 全量 Node 测试（无真机环境下自动跳过依赖实机的用例）
npm test

# Debug 五工具专项测试与 MCP 18 KB 工具描述预算检查
npm run test:debug-five
npm run budget:debug

# 必需回归文件检查与需求追踪检查（含 --run 实跑模式）
node scripts/ci/check-required-files.mjs
npm run check:requirements
npm run check:requirements:run

# PR 差异治理、测试完整性与敏感信息扫描
node scripts/ci/check-governance.mjs --base <base-sha> --head <head-sha>
node scripts/ci/check-test-integrity.mjs --base <base-sha> --head <head-sha>
node scripts/security/scan-secrets.mjs --base <base-sha> --head <head-sha>

# 资源性能基线检查与本地 pre-push 敏感信息钩子安装
npm run perf:baseline
npm run hooks:install
```

## 相关文档

- [docs/MCP-TOOLS.md](docs/MCP-TOOLS.md)：17 个 MCP 工具的完整参数、返回结构、典型流程与错误码说明
- [deliverables/rune-prototype/app/README.md](deliverables/rune-prototype/app/README.md)：Rune 原生桌面壳构建、场景夹具与安装/回滚说明
- [demo/agent-loop/README.md](demo/agent-loop/README.md)：无硬件沙箱 Agent Loop 演示说明
- [specs/debug-five-tools-contract.md](specs/debug-five-tools-contract.md)：调试五工具行为定义参考
