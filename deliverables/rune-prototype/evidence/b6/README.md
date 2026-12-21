# B6 证据：Debug 只读观测 + 历史回看（item 134）

日期：2026-12-21（Asia/Shanghai）
分支：`rune-recon`
证据运行基线：`e462542`（main `0eedd6a` 已合入；B6 改动与证据为同一提交）
平台：Windows 10/11 + WSL2 工作区；Rune debug 构建
入口：`D:\rune-target\debug\rune-skylight-prototype.exe`（唯一正式入口；无 `SKYLIGHT_SOURCE`、无 `--scene`、无 `--instance`）

本目录保留 B6 的可复测原件：构建/测试日志、两轮隔离 Host + 模拟探针 E2E、四张场景截图、
跨最近 16 条窗口的“仍展开 → 到期撤回”截图、历史/归档查看器截图、窗口侧零 `debug.*` 审计与
历史查看零硬件请求计数。未接真实硬件、串口、SSH 或 OpenOCD；未使用 Electron 产物替代 Rune 验收。

---

## 1. 结论与数字

| 项 | 结果 | 日志 |
|---|---|---|
| Rust 单元测试 | **74 passed / 0 failed**（B6 新增 12 项） | `cargo-test.txt` |
| Rune debug 构建 | **成功**（target `D:\rune-target`） | `cargo-build.txt` |
| 编码/架构守卫 | **37 passed / 0 failed**（Node v24.15.0） | `guards.txt` |
| E2E round1（单窗、四场景、历史/归档） | **19/19 checks passed** | `round1/summary.json` |
| E2E round2（双窗、跨 16 条、到期撤回、归档失效引用） | **36/36 checks passed** | `round2/summary.json` |
| 截图 | 全部 1296×828，窗口完整在屏；几何见 `round1/screenshots.log`、`round2/screenshots.log` | 各 PNG |
| 窗口侧 `debug.*` shell 请求 | **0**（两轮） | `summary.json → zeroDebugAudit` |
| 历史/归档查看硬件动作 | **0**（round1/round2） | `summary.json → scenarios.historyArchive.hardwareActions` |

复测命令（Windows Node）：

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\app
C:\Users\Administrator\.cargo\bin\cargo.exe test  --target-dir D:\rune-target
C:\Users\Administrator\.cargo\bin\cargo.exe build --target-dir D:\rune-target

cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs

cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon
& 'C:\Program Files\nodejs\node.exe' `
  'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\scripts\b6-e2e.mjs' `
  --round 1 --out 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\evidence\b6'
& 'C:\Program Files\nodejs\node.exe' `
  'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\scripts\b6-e2e.mjs' `
  --round 2 --out 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\evidence\b6'
```

E2E 默认清理隔离 home；失败时加 `--keep-home` 保留现场。截图 helper 仅在测试时把 Rune 窗口
居中到屏内再抓取（避免 Windows 级联把窗口放到屏幕外），不改变应用布局或请求行为。

---

## 2. 驱动方式（如实说明）

- **同一运行时**：`scripts/b6-fixture-host.mjs` 启动真实 `createMainHost` + 真实
  `createHostServices`，暴露真实 HTTP `/rpc`、`/mcp` 与 Host 事件面。Rune 进程与 MCP 客户端
  连接同一个 Host 管道/端口；`round*/actions.log` 同时记录 `shell`（Rune）与 `mcp`/`debug`
  （测试 Agent）动作，`round*/fixture.json` 是同一 Host 的实例信息。
- **Agent 调试动作**：全部经真实 `/mcp` JSON-RPC 工具（`debug_session`、`debug_control`、
  `debug_inspect`）发出，日志见 `round*/mcp.log` 与 `actions.log` 的 `entry=debug`。
  Rune 窗口从不直接调用调试工具；窗口只轮询 `devices.list`/`devices.state`。
- **Rune 窗口输入**：`--window-script` 按控件 key 点击（测试工具，不是产品开关），用于展开
  记录、切换双窗、打开历史/归档、读日志；页面里的真实用户路径不变。
- **模拟硬件**：调试适配器是 `node.exe` 执行仓库内假 OpenOCD 夹具
  `test/fixtures/debug-fake-openocd.mjs`（两台模拟探针 MAC=CC:68:C7:8D:B4:0C /
  D4:11:22:33:44:55）；串口传输是内存 `FakeTransport`（真实 `SerialLogService`/真实日志落盘，
  不打开系统串口）；SSH 归档/会话是 Host 注入投影，不发 SSH 连接。详见 `boundary.txt`。
- **隔离**：Host 与 Rune 使用同一隔离 `SKYLIGHT_HOME`/`USERPROFILE`（WSL 环境变量不会传给
  Windows exe，故由 orchestrator 显式设置）；MCP 客户端注册为 `kind:'mcp', project:'rune-b6'`。
- 未使用真实 Agent CLI 可用的外部环境；本轮驱动为**真实 Rune 窗口 + 真实 Host MCP 通道 +
  测试驱动脚本**。没有把 Electron 线作为验收依据。

四场景（round1）：

1. **Agent 未发起**：`round1/agent-idle.png`；Host 统计 `debugCalls=0`、`adapterSpawns=0`、
   `debugSessions=0`；窗口只有设备只读轮询。
2. **全程无人点击**：`round1/no-click.png`；点击前窗口 shell 动作仅 `devices.list/state`，
   零 `debug.*`。
3. **对话停止**：`round1/conversation-stop.png` 与 `conversation-stop-final.png`；停止时
   `mcpCallsAtStop=3`，等待后 `mcpCallsAfterIdle=3`（Agent 未再发调试动作）。
4. **结束后查看**：`after-end-before-expand.png` / `after-end-expanded.png`；Host 会话已关闭，
   窗口仍可展开 `b6-r1-capture-a` 现场；展开窗口段请求仅
   `devices.list, devices.state, devices.list, devices.state`。

同源正文：MCP `debug_inspect` 对 `snap-1` 返回寄存器
`pc=0x42015a2b, ps=0x00060920, a1=0x3fcdb1a0`；窗口 `after-end-expanded.png` 显示同一快照
`snap-1` 的 PC/PS/A1 与 stop/预算，且缺失项如实标为“未采集”（变量/任务 `elf-not-captured`，
行号 `no-line-table`），不补造。

---

## 3. 跨最近 16 条窗口（round2）

用例：`b6-r2-capture-a` / `snap-1`，真实调试时钟偏移 `-(600000-60000)ms`，使快照在真实时间
约 60s 后到期；随后 16 个 halt/resume 操作把 capture 挤出 Host 的“最近 16 条”窗口。

Host 侧（`summary.json → cross16`）：

- `operationsTotal=19`, `operationsReturned=16`, `operationsTruncated=true`；
- `captureStillListed=false`（capture 已滑出 Host 最近 16 条）；
- 到期前 MCP `debug_inspect` 对 `snap-1` **ok**；
- 到期后 `debug_inspect` 返回 `ok:false`、`code:"expired"`、`message:"快照已过期"`、
  `details.reason:"snapshot-expired"`、`details.snapshotId:"snap-1"`。

窗口侧：

- `round2/dual-pane.png`：左窗 A 的 capture 记录处于**已固定**展开（“该记录已滑出 Host 最近
  16 条窗口；窗口侧保留引用，正文到期自动撤回，不显示旧值”），快照正文可见；右窗 B 的
  capture 正文同时可见（双窗隔离、同一 Host 只轮询 `devices.list/state`）。
- `round2/cross16-expired.png`：到期后下一拍轮询，A 记录仍保留
  `op=b6-r2-capture-a · snapshot=snap-1 · state=expired`，正文替换为
  “正文不可用（快照已过期 snapshot-expired）”，**不再显示 PC/寄存器等旧值**；
  右窗 B 的 `snap-2` 正文仍可用，证明到期只作用于 A、双窗互不串值。
- 两拍期间窗口侧 `debug.*` 仍为 0（`zeroDebugAudit.shellDebugCalls=[]`）。展开/收起只改
  本地 `observe_open/observe_reading`，没有额外 Host 请求。

---

## 4. 历史与归档

`round1/history-log.png`、`round1/history-archive.png`、`round2/history-log.png`、
`round2/history-archive.png`。

- 日志：`logs.sessions` + `logs.settings` + `logs.read`（round2 的 `serial-log-2` 读到
  `RX B boot: fixture serial B` / `RX B ready` 两行；坏行数 0）；UI 同时展示 prune 预演/执行
  控件与 `logs.settings` 摘要；本轮 E2E 未点击 prune 按钮（控件已接入，动作在 Host 白名单，
  以避免在证据运行中改写日志）。
- 归档：`ssh.archive.get` 返回夹具归档（fixture login / uname / exit，4 行、1 条输入、100×30），
  `ssh.archive.now` 控件已接入；本轮 E2E 未点击“立即归档”。
- 归档语义：只承诺持久引用，正文取决于 Host 快照。`Debug 只读引用（本窗口）`优先列快照引用：
  - `op=b6-r2-capture-b · snapshot=snap-2` → **正文可用（Host 快照仍可读）**（截取时尚未到期）；
  - `op=b6-r2-capture-a · snapshot=snap-1` → **正文不可用（快照已过期 snapshot-expired）**，
    操作/快照标识保留。
- 打开历史、读日志、读归档期间，窗口动作仅 `devices.list/state/host.status/sessions.list/
  logs.*/ssh.archive.get`；`hardwareActions=[]`，没有串口/SSH/探针/OpenOCD/`debug.*` 动作。
- 历史/归档查看器不连接硬件、不写日志文件；prune 仅在点击后经 Host 执行。

---

## 5. 边界与 Host 契约记录

- 不接真实硬件/串口/SSH/OpenOCD；不安装覆盖；不 push/合 main；不改打包分发与其他工作区；
  构建只用 `D:\rune-target`。详见 `boundary.txt`。
- 发现并如实记录（未改 Node Host 生产行为）：
  1. 契约没有 `ssh.archive.list`，窗口只能从 `sessions.list` 的 SSH 会话枚举归档读取入口；
     `ssh.archive.get/now` 以 sessionId 为键。
  2. `logs.read` 的 Host 参数表未列 `projectKey`，但 handler 读取 `ctx.params.projectKey`；
     Rune 按实际 handler 发送该字段，Host 忽略未知参数，行为正常。此项是契约表与实现的差异。
  3. 真实串口会话的 `devices.list` 端点可能未绑定（`deviceId:null`）；窗口先用
     endpoint locator/bindingEvidence，再仅在唯一/已验证时回退到持久身份（MAC==stableId），
     不猜测。
  4. 快照正文只存在于 Host 缓存；窗口逐拍按同一 `expiresAt` 校准，Host 不返回该操作后仍
     保留标识并在到期撤回。该行为由 round2 的 16 条滑出用例覆盖。
  5. 跨 16 条用例中的“观测已陈旧（stale: observed-older-than-5s）”是测试时钟偏移造成的
     Host 反馈提示，不是窗口伪造；窗口照样按绝对 `expiresAt` 裁决。
- 本轮未注入真实硬件故障；模拟探针只用于隔离 Host 的两设备/双窗用例。

---

## 6. 文件

```
round1/summary.json / actions.log / mcp.log / host-out.log / host-err.log
round1/agent-idle.png / no-click.png / conversation-stop.png / conversation-stop-final.png
round1/after-end-before-expand.png / after-end-expanded.png
round1/history-log.png / history-archive.png
round2/summary.json / actions.log / mcp.log / host-out.log / host-err.log
round2/agent-idle.png / dual-pane.png / cross16-expired.png
round2/history-log.png / history-archive.png
round1/screenshots.log / round2/screenshots.log（截图时窗口/屏幕几何）
cargo-test.txt / cargo-build.txt / guards.txt / boundary.txt
```

`summary.json` 保存每个 check、场景计数、Host 的 cross16 原始裁决、窗口/历史动作聚合；
`actions.log` 是 Host dispatcher 的逐条 `rpc/shell/debug` 记录；`mcp.log` 是测试 Agent 的
MCP 请求/响应。证据运行使用临时 home（`D:\rune-b6\run-r*`），本目录只保留投影与截图，
不包含真实硬件或真实 SSH 凭据；`fixture.json`/`summary.json` 中隔离 Host 的 loopback 临时
token 已脱敏为 `<redacted-loopback-token>`。
