# 独立主机与桌面壳 · 交付汇总（37/37 + 4 个收尾单元）

- 日期：2026-12-14
- 结论：**可以交付**。38 个单元中 37 个完成并合入 main；U38（退役）由 owner 决定取消，DSH 桌面端内置入口保留（有人喜欢用，不能赌死这条路）。
- 收尾单元：U40（桌面壳打不开的最后一组根因）、U41（DSH 0.3 服务端准入）、U57（DSH 0.3 客户端半边）、U58（ensure-electron 版本校验）全部合入并通过门禁。
- main HEAD：以 `git log -1` 为准（2026-12-14 收尾为 `2a217e1`）。

## 一、交付形态

| 形态 | 入口 | 说明 |
|---|---|---|
| 独立主机 | `node app/main.mjs` | 一个进程拥有串口 / SSH / 日志 / 归档 / 审计；回环 HTTP + WS；39 个动作、15 个事件；Windows 优先、系统 Node，不依赖 DSH |
| 桌面壳 | `npx electron shell/main.mjs` | Electron 薄壳：发现/拉起主机 → 开窗 → 转发；左侧三层导航（项目→agent→会话），沿用并重做会话视图；Electron 已列入 devDependencies |
| MCP 面 | `node mcp/proxy.mjs` | stdio 冷启动代理，9 个工具冻结，全部打到主机 `POST /rpc` |
| CLI | `node scripts/serial-cli.mjs` | 命令行通道；`--dsh-session` 旧参数与 DSH 探测保持现状（U38 取消） |
| DSH 插件（旧形态，保留） | `index.js` + `cordis.patch.yml` | 保留在包内（`package.json` 的 `dsh`/`exports` 段不动），与独立主机并存 |

## 二、验收证据

- **全量测试**：Windows `npm test` = **1505 tests / 1500 pass / 0 fail（工程项）/ 3 skip**；两条 @real-device 在 COM20 上是设备争用（同轮两条用例互抢端口，跑完 probe 立即可打开端口，单跑 2/2 通过），属环境。合并后在 main 上独立复跑（分支绿 ≠ 合并绿）。
- **DSH 0.3 桌面插件**：服务端准入 + 客户端半边全部修好，owner 2026-12-14 重启实测：**插件激活成功、面板正常、端口列表有内容**。
- **构建零漂移**：`node scripts/build-client.mjs` 后 `git status` 干净（client.js sha256 6dc95b81…）。
- **桌面壳截图证据**：51 张（S01–S48 全场景 + 尺寸/跨页令牌图），见 `deliverables/U-standalone-host-截图/`；记录见 `deliverables/U-standalone-host-截图核对记录.md`，两轮红线评审见 `deliverables/U36-评审报告.md`（第 2 轮定点复核 🟢，K1–K7 全关）。
- **变异红证**：U36 的 M1–M7、U37 的 M1–M3 等全部先红后逐字节还原。
- **契约冻结**：39 动作 / 15 事件 / 9 工具 / 9 个主机错误码；两份冻结文档见主机架构工作区 deliverables（tech-spec v5 `a00db21` 与功能拆分）。

## 三、单元完成情况

- Batch 0–3 全部合入 main；Batch 4：U34/U35 完成，U36（桌面壳证据）两轮返工后 🟢 合入，U37（事件护栏收敛）🟢 合入，**U38 取消（owner 2026-12-13）**。
- 收尾单元（2026-12-14 全部 🟢 合入）：
  - **U40** 桌面壳打不开：`host.window.show` 接线、入口判定、electron 钉 44.12.2、截图证据；两轮 + 定点复核 🟢。
  - **U41** DSH 0.3 服务端准入：`admitUpgrade` 双形态（0.2 `admitConnection` / 0.3 框架 `webserver/authorize` peer 第四参）；红线评审 🟢。
  - **U57** DSH 0.3 客户端半边：`ctx.shell` 严格代理探测、`connection.rpc.call`/`openWebSocket` 传输内核、`ports.list` 别名路由、失败信封 `details` 补齐；红线评审 🔴→返工→定点复核 🟢，四条变异红证。
  - **U58** `ensure-electron` 版本校验：固定版本 / `dist/version` 三重校验，win32 用 `npm.cmd`+shell，run 结果检查；7 条用例含真实子进程冒烟。
- 每个单元都有自测记录与评审报告（`deliverables/U*-自测记录.md` / `U*-评审报告.md`），红线级单元逐条销账 + 变异。

## 四、已知非阻塞项（不挡交付）

- `test/host-migration.test.mjs` 在 Windows 全量并发下偶发 flake（rename EBUSY/EPERM 或「running twice」marker），单跑/复跑均绿；属测试环境，不属产品缺陷。
- 计时型 flake 登记（负载高时偶发、单跑均绿）：`shell-mount`（已改为 waitFor 轮询，75b8474）、`ssh-terminal-wait-exec:101`、`stream-gap-client:189`、`u36-shell-fixes` 的 B9/B11/K5/K6 挂载用例；`@real-device` 在同一轮里两条用例互抢 COM20。全量红先单跑复现再归因。
- 本机环境注意：主仓目录被打过 **Low 完整性标签**，从主仓启动 electron 会被降为低完整性进程、Chromium 沙箱直接断点（退出码 2147483645）。修法 `icacls <repo>\node_modules\electron\dist /setintegritylevel (OI)(CI)M`；在主仓重装 electron 后要重跑一次。
- S03/S09 两张空态截图仅 8 个抗锯齿像素差；S45 字节与上轮相同但走的是生产 preload 接缝（K1 已按源码与测试独立验证）。
- N4 两条已按 owner 委托定案并落记录：P9/P10 遮罩覆盖壳侧栏（按 C15）；S04 顶栏进度由 P6 按钮进度承载（记偏差）。
- DSH 插件形态的测试（`host-rpc.test.mjs` 等）继续保留并全绿——旧入口仍可用。

## 五、待 owner

- **MCP 服务器验收**（item 45）：owner 2026-12-14 放行「现在开始」，验收已实机执行：
  主机冷启动、发现文件、stdio 代理 9 工具、HTTP `/mcp`（带令牌可用/无令牌 401）、
  真实 agent 调用 `serial_status`、优雅关机清理全部通过；无 COM 设备、SSH 端口未开两项
  环境限制已如实记录。详见 `deliverables/U-MCP-工具面-验收记录.md`。
- Orca `bot tools` 的 stdio 注入在本机版本上不可用（`Executable not found in $PATH: stdio`，
  上游兼容性缺口，服务器本身已验证可用）；bot 目录改用项目级 `.mcp.json` 接入，
  下一个 bot 会话生效。见验收记录第六、五节。
- U38 已取消：不再安排退役类改动；如将来要动旧入口，先问 owner。
