# U · v1.3 存量人工调试路径清理 报告（Electron 线）

- 工作区：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\devicebar-electron`（WSL：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/devicebar-electron`）
- 分支 / 基线：`devicebar-electron` @ `ef3df92701c9fce77b417410254a615752d7053f`（`git rev-parse HEAD` 核对；基准继承 item 128 冻结 HEAD）
- 依据：`debug-d0/deliverables/design-input/明窗-Debug只读观测界面-v1.3.md`（只读来源；已复制到本工作区 `deliverables/design-input/明窗-Debug只读观测界面-v1.3.md` 并提交。源文件为 CRLF，按本仓库 `.gitattributes` 的 `*.md eol=lf` 规整为 LF，内容逐行相同；工作区副本 sha256=`4298a85453d12a094adf5c75a4b4978e8fc7a50aae48f4d1077c50b3f7e7ad7a`）
- 范围：Electron 壳/窗口与 Host 侧旧 D1 `sim.debug` / D4 `debug.openocd` 人工调试入口清理，及 v2.0 五工具/只读证据通道防回归。未改 `debug-d0`、未碰 `rune-recon`、未接真机/未跑真实 OpenOCD/未打开真实串口或 SSH、未 push/合 main/打包/安装/跑 `git worktree`/rebase/force。
- 证据：`deliverables/evidence/v1.3-legacy-debug-cleanup/`（`path-audit.txt`、`targeted-tests.txt`、`full-test.txt`、`README.md`、`SHA256SUMS`）

## 1. 改动摘要

| 文件 | 改动 |
|---|---|
| `host/drivers/debug-sim.js`、`host/drivers/debug-openocd.js` | 删除旧 D1/D4 壳能力声明（`sim.debug` / `debug.openocd`，`action:null`、`entries:['shell']`） |
| `host/driver-catalog.js` | 移除 `debugSimDriver` / `debugOpenOcdDriver` 的 import 与 `DRIVERS` 条目；壳能力只剩 `devices.list` / `devices.state` |
| `host/debug-service.js`、`host/debug-sim-adapter.js` | 删除旧 D1 模拟调试服务与模拟适配器（仅旧入口使用） |
| `host/debug-openocd-service.js` | 删除旧 D4 真实 OpenOCD 壳服务（含旧 `open/run/read/cancel/close/feedbackFor` 控制路径）；门禁函数/常量移入共用 `host/debug-gate.js` |
| `host/debug-gate.js` | 收拢 `DEBUG_OPENOCD_FLAG`、`DEBUG_OPENOCD_PATH_ENV`、`debugOpenOcdGateProblem`、`debugOpenOcdEnabled`；保留三条门、绝对路径、隔离根、与 `SKYLIGHT_DEBUG_SIM` 互斥的拒绝规则 |
| `app/services.mjs` | 组合根不再创建 `debug` / `debugOpenocd`，不再导出这两个服务键；只创建 `debugTools`（门禁来自 `host/debug-gate.js`）；只 dispose `debugTools` |
| `host/device-actions.js` | `recentProjectionOf` 只消费 `ctx.services.debugTools.feedbackFor`；去掉对旧 `debug` / `debugOpenocd` 的遍历；只读设备投影与串口回退不变 |
| `host/debug-openocd-adapter.js` | 删除旧 D4 专用 `probe` / `status` 方法与派发分支；保留五工具共享的 `open/state/capture/live-read/halt/resume/step/reset/breakpoint-*/watchpoint-*` 及共享启动/停止台账/资源回收 |
| `host/debug-tool-service.js` | 门禁 import 改从 `host/debug-gate.js`；更新 v1.3 唯一真实调试入口注释 |
| `host/debug-session.js`、`host/debug-tools-contract.js` | 共享模块注释更新（五工具共享；旧 D1/D4 入口已删除）；行为不变 |
| `test/debug-service.test.mjs` | 12 项旧 D1 行为用例改写为 v1.3 清理防回归（旧能力/驱动/文件/组合根缺失、双入口拒绝、旧服务不被调用、窗口只读、门禁拒绝规则保留） |
| `test/debug-openocd-service.test.mjs` | 13 项旧 D4 行为用例改写为 v1.3 清理 + 五工具/授权/窗口证据防回归（关闭/开启两态、旧壳 `/rpc` 不可达、已授权 Agent 可调试、当前与历史证据可读） |
| `test/debug-openocd-adapter.test.mjs` | 14 项适配器测试改走共享 `capture` 方法；断言旧 `probe`/`status` 返回 `session/validation-failed(unknown-method)`；用例总数不变 |
| `test/device-actions.test.mjs`、`test/device-shell-entry.test.mjs` | `shellActions()` 期望更新为 `['devices.list','devices.state']` |
| `docs/ARCHITECTURE.md` | 评审五问模板追加「人机分工（v1.3 起与上面五问一起答）」一行 |
| `docs/MCP-TOOLS.md` | v2.0 五工具章节追加 v1.3 存量清理说明；入口/授权语义不变 |
| `specs/debug-five-tools-contract.md` | 附录顶部追加 v1.3 更新说明；A.4 #5、A.7 #5、B.5 #4 的 D4 壳入口保留/互斥决策标注为已删除（五工具契约、授权与拒绝规则、只读证据通道正文未改） |
| `scripts/debug-d4/dev-mcp-openocd.mjs`、`scripts/debug-d4/run-s3-phase-b.mjs` | 历史开发脚本仅门禁 import 改指向 `host/debug-gate.js`（前者被现有测试 import，必须可用；脚本不进入产品装配） |
| `.gitattributes` | 为本证据目录无扩展名 `SHA256SUMS` 钉 `text eol=lf` |
| `deliverables/design-input/明窗-Debug只读观测界面-v1.3.md` | 从 `debug-d0` 只读来源复制并入库（LF 规整） |
| `deliverables/evidence/v1.3-legacy-debug-cleanup/*` | 核查命令输出、定向测试原文、全量测试原文、README、SHA256SUMS |
| `client.js` | 未改、未重建（`client-src/` 无改动，无需 `node scripts/build-client.mjs`） |

## 2. 核查路径清单（文件/行号与命令依据）

核查命令与原始输出见 `deliverables/evidence/v1.3-legacy-debug-cleanup/path-audit.txt`。

### 2.1 入口面（Electron 菜单、快捷键、命令、设置、启动参数/环境变量、自动重连）

- `shell/main.mjs`：无应用菜单/托盘调试菜单（`shell/main.mjs:795` 隐藏原生菜单栏 `setMenuBarVisibility(false)`）；无 `Menu` / `globalShortcut` / `accelerator` / `registerShortcut` / `before-input-event`；`process.env` 仅 `SKYLIGHT_SHELL_NO_AUTOSTART`（测试用，`:1343`）；`process.argv` 仅壳启动参数（`:382`、`:559`），无调试入口。命令输出见 `path-audit.txt` §4。
- `shell/preload.mjs`、`shell/preload-kernel.mjs`、`shell/ipc-channels.mjs`：只暴露通用 `rpc/events/stream/onHostFailed/windowCommand` 接缝，通道名仅 `skylight:rpc`、`events`、`subscribe/unsubscribe/stream-ack` 等；无调试专用 preload/IPC 通道。
- `shell/bridge.mjs`、`shell/host.mjs`、`shell/window.html`：只负责回环 HTTP/WS 桥与槽挂载；`window.html:632` 的“会话行右键菜单”是既有会话菜单样式注释，无调试动作；无调试启动/自动重连入口。
- `client-src/`：窗口只读模型 `client-src/model/device-status-model.js` 只调用 `devices.list` / `devices.state`；`client-src/ui/device-status.js` 仅渲染“调试中”块/局部提示与既有证据/刷新回调（打开日志/历史查看器）；`client-src/model/device-status-model.js:272,279` 只是比较反馈字符串 `debug.session.close` 以解除提示，不调用 action。`client-src` / `shell` / `mcp` 源码扫描旧入口名（`sim.debug`、`debug.openocd`、`SKYLIGHT_DEBUG_SIM`、`SKYLIGHT_DEBUG_OPENOCD`）无命中（`path-audit.txt` §4；`mcp/` 只有五工具 `debug_*` 经 `/mcp`，见下）。
- 设置项/自动重连：`client-src/lib/settings-constants.js`、`shell/` 与 `app/` 中无调试设置或自动重连调试入口；普通串口重连/SSH 重连逻辑未改。

### 2.2 中间面（前端动作、preload、IPC、壳专用 RPC、Host 注册）

- `host/actions.js:837-849`：`SHELL_BOUND` 只从 `DRIVER_REGISTRY.capabilities` 里 `action:null` 且 `entries:['shell']` 的能力生成；删除旧 debug drivers 后只剩 `devices.list` / `devices.state`。
- `host/actions.js:2254-2257`：`dispatchShell` 只走 `SHELL_BOUND`；`host/actions.js:2265-2267`：`dispatchDebug` 只走冻结五工具 `DEBUG_BOUND`（`debug.session/inspect/control/trace/experiment`）。
- `host/host-server.js:412-420`：`/rpc` 仅当 `handlesShell(action)` 为真才走 `dispatchShell`，否则走公开 41 动作 `dispatch`；`debug.*` 与旧 `sim.debug`/`debug.openocd` 均落到未知动作 `host/internal`（不触发处理器）。
- `host/host-server.js:483-489`：仅 `/mcp` 的 `tools/call` 经 `handlesDebug` 选路到 `dispatchDebug`；`mcp/proxy.mjs:509-513` 将 `debug_*` 工具切到 `/mcp`，不进入公开 `/rpc`。
- `host/driver-catalog.js`：`DRIVERS = [serialPortCatalogDriver, demoProbeDriver, deviceProjectionDriver]`；无 `debug-sim` / `debug-openocd` 驱动；公开 41 动作、17 个 MCP 工具不变。
- `host/device-actions.js:369-445`：壳 `devices.state` 只追加只读 `recent`（`recentProjectionOf`）；现只向 `ctx.services.debugTools.feedbackFor` 取已有调试摘要，不再有旧 `debug`/`debugOpenocd` 分支。串口回退只读本会话缓冲/raw 游标。

### 2.3 终点面（旧 D4 控制入口、旧 driver/catalog/services 创建、旧 loop、失效配置）

- 基线 `app/services.mjs:20-21,209-236,248-250,255-257`：
  - `createDebugService`（旧 D1）与 `createOpenOcdDebugService`（旧 D4）曾分别创建并导出 `debug` / `debugOpenocd`；
  - 五工具关闭时 `debugOpenocd` 的 `enabled` 为 `debugOpenOcdEnabled(env) && debugTools.stats().enabled !== true`，即五工具未启用时旧 D4 服务会重新启用（旧入口暴露点）。
  - 清理后：`app/services.mjs:14-16,209-219,230-235` 只创建 `debugTools`，`services.debug` / `services.debugOpenocd` 不存在；关闭时 `debugTools.stats().enabled=false`，不构造适配器/进程/计时器/监听。
- 基线 `host/device-actions.js:377-380`：旧循环 `[ctx.services.debug, ctx.services.debugOpenocd, ctx.services.debugTools]` 已改为只读取 `debugTools`（`host/device-actions.js:380`）。
- 基线 `host/debug-openocd-service.js`（906 行）：旧 D4 壳服务（`open/state/read/cancel/close/run/stats/feedbackFor`、旧 `probe`/`status` 调用、`SKYLIGHT_OPENOCD_PREFIX_ARGS` 读取与 `SKYLIGHT_DEBUG_OPENOCD` 门禁实现）。已删除；门禁函数移入 `host/debug-gate.js:80-100`。
- 基线 `host/debug-service.js`（577 行）+ `host/debug-sim-adapter.js`（108 行）：旧 D1 模拟调试服务/适配器，`sim.debug` 唯一后端。已删除。
- 基线 `host/drivers/debug-openocd.js`（116 行）、`host/drivers/debug-sim.js`（127 行）：旧 F7 壳能力声明，已删除。
- 基线 `host/debug-openocd-adapter.js:1168-1178`（`statusImpl`）、`:2023-2105`（`probeImpl`）、`:2158-2160`（`METHODS` 含 `probe`/`status`）：旧 D4 专用控制方法（`probe` 为无条件 halt→读 pc/ps/a1→resume；`status` 仅旧 D4 复核链路）；已删除并移出 `METHODS`，未知方法统一 `session/validation-failed`（`unknown-method`）。
- 失效配置：`SKYLIGHT_OPENOCD_PREFIX_ARGS` 不再被任何产品代码读取（五工具固定 `prefixArgs: []`）；`SKYLIGHT_DEBUG_SIM` 不再启用任何入口，仅保留 `host/debug-gate.js:95-97` 的互斥拒绝规则（避免旧配置同时放行两条调试路径）。
- 证据：`path-audit.txt` §1–§5；`targeted-tests.txt` T1。

### 2.4 五工具关闭/开启两态的实际链路

- 关闭态（默认/三条门缺一）：`app/services.mjs` 创建 `createDebugToolService({ enabled: debugOpenOcdEnabled(env) })` → 门禁 false → 服务 `active=false`；`debug.session.open` 返回 `unsupported`（`details.reason=debug-disabled`），不构造适配器/进程；`probes` 仅只读枚举；`host-server` `/rpc` 对 `debug.*`/`sim.debug`/`debug.openocd` 返回 `host/internal`；`devices.state` 无伪造调试反馈。验证见 `test/debug-service.test.mjs`、`test/debug-openocd-service.test.mjs`。
- 开启态（三条门全部满足）：唯一真实调试服务为 `debugTools`；授权 Agent（MCP 项目令牌）经 `/mcp` → `dispatchDebug` 调用五工具，可 `open → state → capture → inspect(read snapshot) → close`；共享 `DebugSession`/`debug-openocd-adapter`/资源回收/授权拒绝规则保留；窗口 `/rpc`（root+shell）仍不能调用任何调试动作，只能读 `devices.state.recent.feedback` 与历史快照证据。验证见 `test/debug-openocd-service.test.mjs` 与既有 `test/debug-five-*.test.mjs`。

### 2.5 未发现项

- Electron 菜单/快捷键/命令/设置项/启动参数/环境变量/自动重连中未发现人工调试发起、附加、控制、重试或代发入口（`path-audit.txt` §4）。
- `client-src` 未发现任何 `debug.*` / `sim.debug` / `debug.openocd` 动作调用或按钮；仅既有只读提示/证据渲染。
- preload / IPC / bridge 未发现调试专用通道；只有通用 RPC/事件/数据流。
- Host 公开 41 动作与 MCP 17 工具中无第六个万能 debug 入口；旧 D1/D4 driver/capability 已无注册。
- Rune 线已由 item 128 审计确认原型 UI 无人工调试入口（引用只读文件 `rune-recon/deliverables/rune-prototype/evidence/r5-devicebar/debug-entry-audit.txt`），本单元未重复审计、未触碰 `rune-recon`。

## 3. 已删路径

- 文件：`host/drivers/debug-sim.js`、`host/drivers/debug-openocd.js`、`host/debug-service.js`、`host/debug-sim-adapter.js`、`host/debug-openocd-service.js`。
- 组合根：`app/services.mjs` 的 `debug` / `debugOpenocd` 创建、返回键、`dispose` 调用。
- 驱动清单：`host/driver-catalog.js` 的两个旧 driver import/条目。
- 旧 loop：`host/device-actions.js` 对 `services.debug` / `services.debugOpenocd` 的反馈读取。
- 旧 D4 专用方法：`host/debug-openocd-adapter.js` 的 `probeImpl` / `statusImpl` 与 `METHODS` 中的 `probe` / `status`。
- 失效配置/旧兼容分支：`SKYLIGHT_OPENOCD_PREFIX_ARGS` 解析与 D4 `prefixArgs` 透传入口；旧 D4 服务门禁互斥回退（五工具关闭时不再构造 `debugOpenocd`）。
- 说明：`host/debug-gate.js` 中 `SKYLIGHT_DEBUG_SIM` 互斥拒绝保留，不是旧启停开关，不启用任何服务；`scripts/debug-d1`、`scripts/debug-d4` 历史开发/证据脚本保留在 `scripts/`（不进入产品装配与运行时），仅被现有测试直接 import 的 dev MCP/门禁导入更新为 `host/debug-gate.js`；旧 `deliverables/evidence/debug-d1`、`debug-d4` 历史证据未动。

## 4. 保留项与理由（含调用方）

| 保留项 | 调用方/理由 |
|---|---|
| `host/debug-tool-service.js` | v2.0 五工具唯一执行路径（`host/debug-tool-actions.js` → `host/actions.js` 的 `dispatchDebug` → `/mcp`）；授权/grant/资源台账/清理/`feedbackFor` 只读证据通道都在此，删除旧服务后保留为唯一真实调试入口 |
| `host/debug-session.js` | 共享会话状态机（单在途/generation/取消/超时/closeOnce/隔离）；调用方 `host/debug-tool-service.js` 与 `test/debug-session.test.mjs`、`debug-five-*.test.mjs`；旧入口不再调用 |
| `host/debug-openocd-adapter.js` | 五工具共享真实 OpenOCD 适配器（`host/debug-tool-service.js`、`host/debug-openocd-adapter` 测试、五工具 fixture 测试）；保留启动/停止台账/进程树/响应上限/资源回收；只删旧 `probe`/`status` |
| `host/debug-gate.js` | 共用隔离根/调试门禁（`app/services.mjs`、`host/debug-tool-service.js`、`scripts/debug-five/grant.mjs`、dev MCP 脚本、测试）；保留全部现有授权/拒绝规则（真实用户根、绝对路径、三条门、与 `SKYLIGHT_DEBUG_SIM` 互斥） |
| `host/debug-tools-contract.js`、`host/debug-tool-actions.js` | 五工具冻结动作名/错误码/动作行；被 `host/actions.js`、`host/mcp-face.js`、`host/host-audit.js`、`host/debug-tool-service.js` 引用 |
| `host/debug-grants.js`、`host/debug-elf.js`、`host/debug-event-source.js`、`host/debug-experiment-math.js` | 五工具授权/ELF/串口事件源/实验纯计算；由 `host/debug-tool-service.js`、`scripts/debug-five/*` 与五工具测试调用 |
| `host/mcp-face.js`、`mcp/proxy.mjs` | 17 个 MCP 工具（含五工具）声明与 `/mcp` 路由；`/rpc` 不接 `debug.*` 的入口边界不变 |
| `host/host-audit.js` | 主机级审计白名单含 `DEBUG_ACTION_LIST`（五工具拒绝/动作可追溯）；既有动作审计不改 |
| `host/device-actions.js` 的 `devices.list` / `devices.state` / `recentProjectionOf` | 窗口唯一只读设备投影与调试反馈展示通道；`recentProjectionOf` 只读 `debugTools.feedbackFor`，不触发调试动作 |
| `client-src/model/device-status-model.js`、`client-src/ui/device-status.js`、`client-src/ui/panel.js`、`client-src/ui/terminal-view.js` | 窗口只读提示与证据展开；只调用 `devices.list` / `devices.state`，不发起/控制/重试/代发调试；`client.js` 因此无需重建 |
| 普通串口发送、SSH 键盘输入/输入权仲裁/复制粘贴、独立烧录（`host/serial-*`、`host/ssh-*`、`host/flash-tool.js`、`host/terminal-input-arbiter.js`、`client-src/model/serial-log-model.js`、`client-src/ui/terminal-view.js` 等） | 按 v1.3 保留原有功能与输入权规则；不检查/过滤用户输入内容；未改 |
| `host/debug-process-adapter.js` 及其隔离测试 | D2 通用假进程适配器；无窗口/壳/RPC/MCP/旧 D1/D4 服务调用方，仅 `test/debug-process-adapter.test.mjs` 与历史 D1 mutation 脚本引用；不构成人工调试入口，按“保留必要隔离测试与历史证据”保留（未新增任何入口） |
| 既有历史证据/报告、`deliverables/evidence/debug-*` | 历史证据只读保留；不修改用户数据 |

## 5. 人机分工规则落点

- `docs/ARCHITECTURE.md` 的「评审五问」模板末尾新增一行（`docs/ARCHITECTURE.md:273`）：
  「**人机分工（v1.3 起与上面五问一起答）**：逐项写明操作由谁发起、人需要看什么、人工操作的具体便利、与 Agent 同时操作时如何避免冲突。串口/SSH 这类直接输入可保留人工入口；需要持续掌控设备执行状态的调试由 Agent 执行，人只观测并通过对话调整。」
- 同步在 `docs/MCP-TOOLS.md:709-713` 的 v2.0 五工具章节写入 v1.3 清理口径与入口边界提示；`specs/debug-five-tools-contract.md:136` 起加 v1.3 更新说明并标注旧 D4 入口历史决策已被取代（未改五工具契约正文、授权与拒绝规则、只读证据通道）。

## 6. 验证与测试结果

所有验证均离线隔离替身：假 OpenOCD 子进程/本机临时端口/合成数据、假设备/假串口；未接真机、未运行真实 OpenOCD、未打开真实串口/SSH。原始输出见 `deliverables/evidence/v1.3-legacy-debug-cleanup/targeted-tests.txt` 与 `full-test.txt`。

| 命令/批次 | 结果 |
|---|---|
| T1 清理防回归 + 五工具 + 设备壳投影：`node --test --test-isolation=none test/debug-service.test.mjs test/debug-openocd-service.test.mjs test/debug-openocd-adapter.test.mjs test/debug-openocd-tcl-wrapper.test.mjs test/debug-session.test.mjs test/debug-dev-mcp.test.mjs test/debug-dev-mcp-openocd.test.mjs test/debug-five-tools.test.mjs test/debug-five-rework-r1.test.mjs test/debug-five-rework-r2.test.mjs test/debug-five-rework-r3.test.mjs test/debug-grants.test.mjs test/device-actions.test.mjs test/device-shell-entry.test.mjs test/device-status-ui.test.mjs` | **154 tests / 154 pass / 0 fail** |
| T2 既有离线回归（串口手动发送 / SSH 键盘输入 / 输入权仲裁 / 复制粘贴 / 窗口客户端）：`node --test --test-isolation=none test/write-data.test.mjs test/serial-service.test.mjs test/ssh-terminal-rpc.test.mjs test/ssh-terminal-input-arbiter.test.mjs test/terminal-input-arbiter.test.mjs test/ssh-terminal-viewport.test.mjs test/ssh-terminal-viewport-unit.test.mjs test/ssh-terminal-input-ui.test.mjs test/client.test.mjs` | **132 tests / 132 pass / 0 fail** |
| T3 架构/契约/隔离守卫：`node --test --test-isolation=none test/architecture.test.mjs test/architecture-guard-mutations.test.mjs test/client-src-isolation.test.mjs test/client-src-drift.test.mjs test/host-contract.test.mjs test/host-service-map.test.mjs test/mcp-face.test.mjs test/mcp-proxy.test.mjs test/driver-contract.test.mjs test/demo-driver.test.mjs` | **194 tests / 194 pass / 0 fail** |
| 全量 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`） | **2014 tests / 1996 pass / 8 fail / 10 skipped / exit=1**，与基线 `ef3df927` 完全同名同数（见下） |
| `test/encoding.test.mjs`（定向复跑） | **5 pass / 1 fail**：唯一失败为基线 `4f74a5b` 带入的 `deliverables/design-input/rereview-125/budget.mjs` 与 `deliverables/evidence/debug-five/rework-r3/adapted/budget.mjs`（`git ls-files --eol` 为 `i/none`）；本次新增/修改源文件全部被 `.gitattributes` 钉住且无 CRLF 入库 |

全量 8 个失败与既定基线逐条一致（无新增红、无用例删除，三份改动测试文件用例数前后均为 12/13/14）：

- `test/ensure-electron.test.mjs` 4 项（已装 Electron 版本与固定 `44.12.2` 不一致的既有基线：`版本一致 + 二进制在`、`dist/version 缺失但包版本对`、`已装 45.7.0…`、`重装后版本仍不对`）；
- `test/host-composition.test.mjs` 2 项（既有基线：`every registered action reaches a real dependency`、`profiles, guard and log settings are real files`）；
- `test/intermittent-tools.test.mjs` 1 项（既有基线：`serial_session open forwards presence options…`）；
- `test/encoding.test.mjs` 1 项（上述 `4f74a5b` 带入的两个 `budget.mjs` 的 `i/none` 既有基线）。

定向验证覆盖：旧窗口控制路径（`/rpc` root+shell）对 `debug.session`/`debug.control`/`debug.openocd`/`sim.debug` 均被拒且零适配器/零会话/零进程；五工具关闭态已授权 MCP `open` 只回 `unsupported` 且不构造适配器；五工具开启态已授权 Agent 可完成 `open→state→capture→inspect(snapshot)→close`，窗口可读当前 `feedback` 与关闭后历史快照；授权拒绝（无 grant open/capture）在触碰硬件前拒绝；串口发送、SSH 键盘输入、输入权仲裁、复制粘贴与窗口客户端既有离线用例全绿。

## 7. 提交与工作区

- 实现提交（含代码/文档/设计输入/报告/证据）：`5e6ba9b75f4f0763c98641318b151422ab7a6b73`（分支 `devicebar-electron`，中文提交信息 `fix(debug): v1.3 清理旧 D1/D4 人工调试壳入口，保留五工具与只读证据`）
- 报告回填提交：见 `git log -1`（仅回填本报告的提交 sha 与工作区状态；代码/文档/证据不改）
- 回填提交后 `git status --short`：为空（工作区干净）
- 未 push、未合 main、未打包/安装、未接真机、未改 `debug-d0`/`rune-recon`、未使用 `git worktree`/rebase/force。

## 8. 边界与未验

- 真实硬件/真实 OpenOCD/真实 COM/SSH 端到端未测（本轮仅隔离替身；既有真实 S3 证据仅作历史基线，不重跑）。
- 历史开发脚本 `scripts/debug-d1`（除既有 dev MCP 门禁 import 外）与 `scripts/debug-d4` 保留作历史证据/复跑记录，不进入产品装配；其中旧 D4 专用 `resource-sampling`/e2e/变异脚本依赖已删除的旧 D4 服务，不再可运行（其历史输出保存在 `deliverables/evidence/debug-d4`）。
- `host/debug-process-adapter.js` 作为无入口的通用假进程适配器保留其隔离测试（见 §4）；若后续要求删除该未接线适配器，将涉及既有 9 项隔离测试的迁移，需另行评审。
- 注：编码基线两项 `budget.mjs` 的 `i/none` 属基线带入，本单元未改动（避免越界修改 `deliverables/design-input/rereview-125` / `debug-five/rework-r3/adapted`）。
