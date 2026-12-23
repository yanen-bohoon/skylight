# 端到端集成验收：MCP 打开的会话必须实时出现在壳面板（item 64）

日期：2026-12-14　验收人：刘照鑫（本人，按 owner 全权授权）

## 结论

通过。MCP（`mcp/proxy.mjs`）调用 `serial_open` 打开间歇会话后，**真壳窗口**（Electron `shell/main.mjs`，
标题 `dsh-io-workbench`）的会话树**实时**出现该会话：项目分组、会话名称、AI 徽标、P2 面板同帧更新；
设备上线后面板**看到与 MCP `serial_read` 同一批行**（98 行，`RX 810 B/s`，`gpio:`/`BSP_POWER`/
`BSP_THERMAL` 序列），并显示 `Device offline (expected)` 等设备再次离线；MCP `serial_close` 后树实时
回到空态；再次打开再次实时出现。全量测试 1533 项、0 失败。

## 现象（owner 报告）

> 错误1　间歇会话应该立刻出现在会话列表中，会话的创建应该带名称、项目，当前一个没有。

## 根因（两处，都在主机侧）

1. **`/events` 首帧 `sessions.reset` 永远是空的。** `app/main.mjs` 里 `new HostEvents({ now })`
   没有注入 `snapshot`，用的是默认空快照；而 `sessions.list` 走的是真服务，所以「命令能列出来、
   面板树却是空的」。修复：新增 `eventsSnapshotOf(host, scope)`，reset 与 `sessions.list` 同一份投影
   （含活动会话合并与作用域解析）。

2. **`/events` 只发 reset + 历史回放，没有实时帧。** `HostEvents` 只把帧写进回放环，`host-server`
   升级时订阅一次就结束；之后任何事件（open/close/rename/presence）都到不了已连接的壳，树只能靠
   刷新重建。修复：`HostEvents.onFrame(listener)` 发布订阅；`handleEventsUpgrade` 先登记监听器
   （带 `pendingFrames` 缓冲，重置帧之前的实时帧先扣下），发完回放再按 `seq > lastSeq` 补发，
   连接断开时注销；每帧按订阅者作用域过滤（`frameVisibleTo`，global 全放行，project 只放本项目，
   无法归属的会话帧不放行）。

## 附带修复（同一条验收路径上暴露的）

- **壳模型说的是 DSH 方言动作名**（`serialLog/session/list` 等 26 条遗留路由），独立主机 `/rpc`
  只认 39 个冻结动作，面板一加载就报「未知动作」。新增 `client-src/lib/host-service-map.js`：
  冻结动作族表 → 模型服务表的唯一翻译处（`actionOf` 从 `ACTION_NAMES` 取名，缺名装配期即炸）；
  组合根在壳模式用它，DSH 插件路径一字未动。
- **壳默认作用域是 project 且 projectKey 为 null** → 树把所有会话都藏起来。壳模式默认
  `scopeLevel:'global'`（root token 的真实作用域）。
- **每会话的日志流把「没给 projectKey」当成默认项目**（第三处，行看不到的根因）：
  `host/stream.js` / `host/ssh-terminal-stream.js` 用 `resolveScope({projectKey})` 从查询串
  派生作用域；壳是 root 令牌、global 作用域，查询串本来就不该带项目键，于是被当成默认项目，
  `service.subscribe` 抛「session not found」→ 1008 关流 → 面板永远 0 行。修复：两条流都接
  `scopeOfRequest` 注入口，独立主机按**令牌**定作用域（root=global、项目令牌=绑定项目），
  查询串的 key 不生效；DSH 路径没有注入口，行为不变。
- **MCP 工具面参数**（前一段已并入本提交）：`serial_open` 补齐 `presencePolicy`/`stableId`，
  `callMcpTool` 统一 `toolArgumentProblem` 参数校验。

## 证据

- 真窗口截图（打开后实时出现）：`deliverables/evidence/u64-mcp-session-live.png`
- 真窗口截图（输出行与 MCP 同源）：`deliverables/evidence/u64-mcp-session-output.png`
  —— 面板 98 行、`RX 810 B/s`；同一时刻 MCP `serial_read` 返回
  `设备重新上线，路径 COM20 → COM20` → `BSP_POWER: 3.3V_TEMP Power Rail -> ON` →
  `BSP_THERMAL: SPI frame OK, 10080 bytes` → …（行内容一致）。
- MCP 返回：`serial-log-1 / 间歇COM20 / project=C:\Users\Administrator\Documents\projects\dsh-io-workbench /
  state=open / presence=offline`；关闭后树空；`serial-log-2` 重开再次实时出现。
- 全量：`node --test --test-isolation=none "test/*.test.mjs"` → tests 1533 / pass 1528 / fail 0 / skipped 5。

## 新增回归

- `test/host-events-snapshot.test.mjs`：reset 快照含活动会话与作用域键。
- `test/host-events.test.mjs`：`onFrame` 实时帧/退订/坏监听器隔离；`subscribe` 作用域透传。
- `test/host-contract.test.mjs`：`/events` 发布帧实时到达；项目订阅者只收本项目帧。
- `test/host-service-map.test.mjs`：每个模型服务都映射到冻结动作名，参数原样透传。
- `test/stream.test.mjs`、`test/ssh-terminal-stream.test.mjs`：令牌作用域优先于查询串
  projectKey；没有注入口时（DSH 路径）仍按查询串派生，行为不变。
- `test/host-contract.test.mjs`：root 令牌不带 projectKey 也能订到流（快照不是 1008）。
- `test/client-state-stores-unit.test.mjs`：壳存储默认作用域补丁（存过的值优先）。
- `test/u36-shell-fixes.test.mjs`、`test/shell-mount.test.mjs`：挂载层赌固定毫秒的等待改为轮询
  （全量并发时 client.js 启动被拖慢导致的假红，与本单无关但会互相遮挡）。
