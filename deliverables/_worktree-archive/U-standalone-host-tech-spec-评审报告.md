# 《独立设备主机 + 桌面壳 + MCP 面 · 技术方案与冻结契约》评审报告

- 评审对象：`deliverables/U-standalone-host-tech-spec.md`，提交 `b435e90`（804 行，本提交只含这一份文件）
- 比对基线：`main` `b8ebce2`（本 worktree 起点 `0331efc`）；`shell-ui-design` 的 `U-shell-ui-spec.md`；分支 `mcp-server` 的 `scripts/mcp-server.mjs` / `scripts/mcp-host-adapter.mjs`
- 评审方式：只读核对（`git show` / `git ls-tree` / `git grep` 对照真实 `main` 与 `mcp-server`），跑了文档一致性检查；未改代码、未提交
- 评审员：严过关｜日期：2026-12-13

## 1 结论

**🔴 退回重做（v2 修订；修订后结构可直接开工，不需要推倒重构）。**

- 阻塞 **9 项**：契约自相矛盾或与真实 `main` / `mcp-server` 不符，照本文写实现会写出与代码/契约不同的东西。
- 必修（不阻塞开工，但 v2 必须一起改）**13 项**：枚举、返回形状、事实错误、边角状态。
- 建议 **6 项**。
- 抽样的 6 个动作本体（参数/返回/错误/幂等）大多已到可直接写实现的程度，缺口集中在 `sessions.open` / `sessions.subscribe` 这两个名字在本文中不存在（被拆成 `serial.open` / `ssh.open` 与 `/events`）、`sessions.rename` 的 `name` 没有存储归属、`logs.prune` 的 `dryRun`/返回形状。
- 复用清单**核对结论：47 个 `host/` 模块中 46 个与 §8 的"复用/重写/退役"对得上，漏了 `host/session-origin.js`**（而 `openedBy` 的实现就在它和 `serial-service.js` 里）。其余关键模块名（`serial-session`、`ssh-terminal-session`、`serial-service`、`session-registry`、`ssh-connect`、`ssh-storage`、`log-archive`、`rpc`、`serial-cli-bridge` 等）经 `git show main:` 核对存在。
- 报告路径：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\host-arch\deliverables\U-standalone-host-tech-spec-评审报告.md`

> 说明：本报告只评审《独立主机 + 桌面壳 + MCP 面》这一份文档；不属于该文档的口径（如"开仓/方向"）没有纳入结论。

## 2 必核项逐条结论

| # | 必核项 | 结论 | 关键依据 |
|---|---|---|---|
| 1 | 可编码性：38 动作 / 15 事件 / 错误表 | 🟡 基本可编码，3 处阻塞波及（B1、B7、B9） | 数得 3+6+5+8+4+12 = 38；事件 E1–E15 = 15；无"待定/视情况/酌情"；但参数错误码二名、12 个沿用动作无逐条声明 |
| 2 | 会话 T1–T12 与主机生命周期 | 🔴 状态机自相矛盾，非法迁移数对不上 | §4.2 T4（第 266 行）允许 `opening→closing`，第 276 行又把 `opening→closing` 列为非法；§9.1 第 730 行 / §9.3 第 751 行称"六条非法迁移"，正文只能数出 3 条 + 1 条并发约束 |
| 3 | MCP 兼容：9 工具 / 参数名 / 只减不增 | 🔴 `host-unauthorized` 与 `kindHint` 让"只减不增"不成立 | 9 工具名与参数逐字对 `mcp-server` 分支一致（下节 2.1）；但 §3.8 第 212 行把 v0 已到达 MCP 的 `kind` 改名 `kindHint`，§4.7 第 521 行新增码、第 525 行称"只减不增" |
| 4 | 壳接口：订阅/游标 seq、E14 重连、私有快通道边界 | 🟡 边界写死，`since > 当前头` 的空档未定义 | 第 434/544/563 行 `seq`、`sessions.reset`、`offsetBytes` 都有；主机重启后 `seq` 从 1 开始，客户端带旧 `since`（大于新头）该做什么没写 |
| 5 | 安全与审计：令牌、stdio 身份、审计字段、命令守卫 | 🟡 令牌/身份/审计字段齐；守卫挂在哪些动作上没写死，非 SSH 审计存储未落地 | §6 第 647 行只说"命中即拦"；`ssh.exec` 经 `session.write` 过守卫（`main:host/ssh-terminal-session.js` 的 `#inspectAgentInput`），但本文没写这条契约；审计表要求串口打开/改名/烧录各一行，而本文指定扩展的是 SSH 的 `SshAuditLog` |
| 6 | 存储与迁移：目录、`uncategorized`、三步幂等 | 🟢 事实核对通过 | `sha256('io-workbench-default')[:16] = a9ddcf91ce0131e2`、`sha256('uncategorized')[:16] = 770a5f097cd8e61e`，与第 178 行完全相同；路径与 `main` 的 `resolveSshDataDirectory` 一致；保留策略与"活动会话永不淘汰"和 `log-archive.js` 的 `.writing` 租约一致 |
| 7 | 复用清单：§8 与真实 `main` | 🔴 漏 `host/session-origin.js` | `main` 有 47 个 `host/*.js`，§8 覆盖 46 个；`session-origin.js` 被 `serial-service.js:16`、`ssh-connect.js:3` import，正是 `openedBy` 的来源 |
| 8 | 协调人三项（U1/U5/U7） | 🟡 需要 v2 落地措辞，功能本身不改 | U1 批准但 §3.5 第 162 行仍写"MCP 9 工具没有 name"；U5 已写进 §3.6，附录状态待改；U7 不批，§R8 第 665 行方向已一致，附录状态待改 |
| 9 | 过度设计 | 🟢 15 个事件都有消费方；38 个动作里新增的集中在 UI 真实需求 | 事件表"壳怎么用"逐条有；动作多由现有 RPC/服务派生；`ssh.archive.*` 不是过度设计，而是**映射错误**（见 B4） |
| 10 | 不写代码 | 🟢 遵守 | 只新增本报告，未改其他文件、未提交 |

### 2.1 抽样 6 个动作的完整性

| 抽样 | 参数 | 返回 | 错误 | 幂等/并发 | 结论 |
|---|---|---|---|---|---|
| `sessions.open`（本文不存在） | 无 | 无 | — | — | 语义被 `serial.open`（第 368–378 行，除 `name`/`project`/`agent` 外与 `parseSerialOpenOptions` 一致）与 `ssh.open`（第 384 行）承载；两份都够写实现 |
| `sessions.close`（第 353 行） | `{sessionId}` | `{sessionId, closed:true}` | not-found / close-timeout / close-failed | 单飞、共用结果、成功后再调 not-found | 🟢 可直接写 |
| `sessions.rename`（第 352 行） | `{sessionId, name}` | `{session}` | not-found / `session/closing` | 同名重复成功不发事件；与 close 单飞 | 🟡 `name` 没有存储归属（B6）；`session/closing` 是 main 不存在的新码却未列入新增码（M3） |
| `host.shutdown`（第 340 行） | `{reason?}` | `{accepted, total, alreadyStopping?}` | human-only / shutting-down | 重复返回 alreadyStopping | 🟢 可直接写 |
| `logs.prune`（第 401 行） | `{project, dryRun?}` | `{projects, deleted, evicted, freedBytes, failed, errors}` | logs/prune / session/prune-refused | 幂等、不删活动会话 | 🟡 `projects`/`failed` 是定时汇总回调的字段，不是 `main` 的 `prune()` 返回；`dryRun` 语义未写（M9） |
| `sessions.subscribe`（本文不存在） | — | — | — | — | 由 `/events` 承载。建立连接→`sessions.reset` 的顺序只写在 §4.8 启动序列，§4.5 没写死；建议补一句"连接建立后第一条必为 `sessions.reset`（或 `session.*` 若 since 有效）"（M11） |

另抽 `serial.open`（第 362–378 行）：参数、返回、错误族、同端口并发第二次 `port/busy` 都齐；`name` 是新增字段，U1 批准后与 MCP 侧对应，OK。

### 2.2 复用清单核对（`git ls-tree -r main -- host/` = 47 个文件）

| `main` 模块 | 本文位置 | 核对结果 |
|---|---|---|
| `host/serial-session.js` / `ssh-terminal-session.js` / `serial-service.js` | §8.1 第 680–681 行 | 存在；声明为原样复用 |
| `host/session-registry.js` | §8.1 第 681 行 | 存在；但实现注释写明 entry 与 meta 在打开时冻结（"Entries are frozen: … its metadata is written once at open"），`rename` 需要可变 `name`，不能"原样复用"（B6） |
| `host/ssh-connect.js` / `ssh-profile-service.js` | §8.1 第 681 行 | 存在 |
| `host/stream.js` / `ssh-terminal-stream.js` / `xterm-assets.js` | §8.1 第 682 行 | 存在 |
| `host/ssh-command-guard.js` / `log-archive.js` / `read-backpressure.js` | §8.1 第 683 行 | 存在 |
| `host/session-origin.js` | **§8 无任何一行** | **漏项（B5）**；`originForChannel` / `resolveSessionOrigin` 是 `openedBy` 的唯一实现 |
| `host/rpc.js` / `serial-cli-bridge.js` / `caller-scope.js` | §8.2、§8.3 | 与退役/重写一致 |
| `host/session-registry.js` 的冻结行为 | §8.1 | 见上（B6） |

其余模块名（`line-assembler`、`log-ring-buffer`、`esp-log`、`ssh-failure`、`ssh-options`、`terminal-keys`、`terminal-text`、`terminal-wait`、`terminal-shell-integration`、`terminal-input-arbiter`、`serial-open-options`、`write-data`、`device-wait`、`dropped-ledger`、`project-scope`、`serial-transport`、`serial-native-close`、`port-catalog`、`ssh-pty`、`ssh-storage`、`ssh-key-store`、`ssh-profile-store`、`ssh-bootstrap-service`、`host-key-verifier`、`ssh-terminal-archive`、`terminal-screen`、`ssh-profile-store`、`agent-tool`、`session-tool`、`ssh-tool`、`flash-tool`、`operation-result` 等）逐一对照存在，没有把已退役的东西写进复用。

## 3 问题定位（节/行）

### 3.1 阻塞（9 项）

**B1 参数错误码有两个名字（§4.4 第 333 行 vs §4.6 第 490 行）。**
第 333 行写"参数缺/错一律 `session/validation-failed`"，第 490 行又定义 `host/validation-failed` 为"动作参数形状错（无更具体族时）"。`main` 里只有 `session/validation-failed`，`host/validation-failed` 是新增码；照本文写实现会两条路都出现，§9.3 的契约测试无法断言。修订：只留一个码并写进 §4.4 通用说明（建议统一 `session/validation-failed`，删除 `host/validation-failed`；如坚持 host 族，则把 §4.4 通用行改掉）。

**B2 状态机自相矛盾，非法迁移不可枚举（§4.2 第 266/273/276 行、§9.1 第 730 行、§9.3 第 751 行）。**
T4（第 266 行）明确规定 `opening → closing`（被 close/主机 stopping 触发）是合法迁移；第 276 行却把 `opening→closing` 列进非法迁移。T11（第 273 行）说"回到 open 或 error（取关闭前状态）"，从 `opening` 进入 `closing` 的关闭失败没有"关闭前状态"可取，该边无目标。§9.1 与 §9.3 都写"六条非法迁移"，正文（第 276 行）只能数出 `closed→*`、`closing→opening`、`opening→closing`、`error→open` 加一条"同 id 并发写"，其中一条还是合法迁移。修订：删掉 `opening→closing`，给出 6 条带 `from/to` 的精确清单；T11 补 `closing(from opening) → error`。

**B3 MCP 面"只减不增"与实际差异清单不符（§3.8 第 212 行、§4.7 第 505–525 行、§9.1 第 729/731 行、§9.2 第 740 行）。**
① v0 的 `serial_status` / `serial_list` 走 `CLI status`、`serial_open` 走 `CLI open`，两者都是 Host 的 session 投影；`main:host/serial-session.js` 的 `getInfo()` 里确有 `kind: 'native'|'bridge'|'unknown'`（`serial-service.js` 的 `listSessions` 也会带上），`mcp-server` 分支适配层把 `...rest` 原样交给 MCP，所以这个 `kind` 已经到过 MCP。§3.8 说"MCP 面不受影响（条目原本没承诺 `kind`）"是把"没承诺"当"没出现"，改名 `kindHint` 就是结果字段改名，和 §9.1 第 8 项"结果字段冻结"冲突。
② §4.7 第 521 行新增 `host-unauthorized`，第 525 行却写"只减不增"，清单只列减少项（`cli/*`、`warnings`、`ssh_exec` 的 `cli/invalid-action`）。而 §9.2 第 3 条规定删/改/重命名一律 breaking，要升 `protocol`；`warnings` 删除和 `cli/*` 消失都属于 breaking，本文没有升版本也没有过渡分支。
修订：列出 MCP v0→v1 的**准确字段差异**并标 breaking；`kind` 要么保留原名不动（另加 `kindHint` 属于加字段），要么按 §9.2 给 `protocol:2` + 过渡。

**B4 归档两个动作的映射反了，且"立即归档"不在 38 个动作里（§4.4 F 第 418–419 行）。**
`main:host/rpc.js` 中 `ssh/terminal/archive` 调 `getSshTerminalArchive(sessionId)` = 读单条；`ssh/terminal/archive-now` 调 `archiveSshTerminal(sessionId)` = 立即归档（写）。而 UI 的 `client-src/model/serial-log-model.js` 同时消费这两个：`fetchArchive`（第 247/3271 行）走 `archive`，`#terminalArchiveNow`（第 3240 行）走 `archive-now`。本文把 `archive` 映射成 `list`、把 `archive-now` 说成"读取形态"，并且 38 个动作里**没有**"立即归档"的写动作——迁移后 UI 的归档按钮没有接口。修订：`ssh.archive.get` ↔ `/archive`；`ssh.archive.list` 需说明来源（现有无此端点，要么标新、要么删）；`archive-now` 单独成动作并给参数/返回；`ssh.archive.get` 的返回写出（当前只有"单条归档"四个字）。

**B5 复用清单漏 `host/session-origin.js`（§8.1 第 676–687 行、§3.1 第 105 行）。**
`main` 的 `serial-service.js:16` 用 `originForChannel`，`ssh-connect.js:3` 用 `resolveSessionOrigin`。本文把 `openedBy` 的落盘规则写成"落盘成现有 `meta.origin`"，但没把 `session-origin.js` 放进复用清单，重写 `app/main.mjs` 时这条映射无归属（放 `actions.js` 还是新文件，两种做法都会长出第二份）。修订：§8.1 补 `host/session-origin.js`（原样复用），§3.1/§3.8 写明 `originForChannel` 在主机侧的 channel 取值（`shell`→human、`mcp`/`cli`→ai）。

**B6 `sessions.rename` 没有存储归属（§4.4 第 352 行、§8.1 第 681 行）。**
`main:host/session-registry.js` 的注释写死 entry 与 `meta` 在打开时冻结（"Entries are frozen … its metadata is written once at open"），`meta` 只有 `origin` / `dshSessionId` / `projectKey` / `createdAt`，没有 `name`。本文说"人工改名只写 `name`"，又说 `session-registry.js` 原样复用；照此实现，`name` 无处读回，`listSessions` 也投影不出。修订：定一个可变 `name` 的归属（例如 session 对象上的 `getName/setName`，或 registry 新增 `names` 表）并写进 §3.1/§4.4/§8.1。

**B7 12 个"沿用动作"没有逐条参数/返回/错误/幂等（§4.4 F 第 404–421 行 vs §4.1 第 237 行）。**
§4.1 说"每个动作表里再逐条声明"，但 F 表只有"新 ID / 现有 RPC / 说明"。其中：
- `ssh.archive.get` 返回形状未写（B4）；
- `logs.settings` 第 402 行写返回 `{retentionDays,…}`，`main:host/rpc.js` 的 `logs/settings` 实际返回 `{settings:{…}}`，`main:client-src/model/archive-viewer-model.js` 读的正是 `result.value.settings` —— 这是把"沿用"写出了 breaking；
- `ssh.profiles.*` 6 个写动作没有 params/enum/errors，`ssh.guard.set` 的保存失败码只写了一句；
- 12 个动作都没有幂等/并发声明。
修订：F 表补四列；`logs.settings` 保持 `{settings:{…}}`；或明确标出这是新契约并按 §9.2 走 breaking。

**B8 `host.status` 的 `sessions` 没有 scope，MCP 会跨项目泄漏（§3.2 第 131 行、§4.4 第 339/505 行）。**
`host.status` 参数 `{}`，返回全部 `sessions.list` 结果；MCP `serial_status` 直接映射 `host.status`。v0 的 `serial_status` 走 CLI `status`，是项目作用域内的会话。v1 这样映射会让一个项目里的 agent 看到别的项目的会话（含 COM 路径、SSH host/user），和 §4.4 `sessions.list` 的 scope 设计冲突。修订：`host.status` 接受可选 `scope`（缺省按调用方项目），或 `serial_status` 改映射 `sessions.list + /health`；在 §4.7 参数映射里写清。

**B9 主机重启后 `since` 大于当前头的行为未定义（§4.5 第 434 行、§4.8 第 544/563 行）。**
`seq` 每个主机运行期从 1 开始；壳重连带上次的 `since`（例如 4096），新主机头是 0/几条，规则只覆盖"N 早于环底"，不覆盖 N 大于当前头。结果：可能永远等不到事件，也可能被实现当成"从头重放"。修订：写死 `since > head ⇒ 先发 sessions.reset`；并在 §4.5 规则 2 里补这一条。

### 3.2 必修（不阻塞，但 v2 一起改）

| # | 位置 | 问题 | 修订 |
|---|---|---|---|
| M1 | §4.6 第 471 行 | 说"码已存在 `host/project-scope`、`host/terminal-keys`"；这两者是 `scripts/build-client.mjs` 的生成区 id，不是错误码。`main` 里没有 `host/*` 错误码，所以"此前被降级成兜底码"对 `host/*` 不成立 | 改成事实描述：host 族是新增；`logs/*` 确已存在但缺族名。保留补族名的动因，删掉错误举例 |
| M2 | §4.6 第 460–473 行 | 表里 10 个"族"，而 `main:host/operation-result.js` 的 `ERROR_CODE_FAMILIES` 只有 session/ssh/device/port 四个键；`terminal`/`flash`/`tool`/`cli`/`host`/`logs` 不在其中。第 475 行又说"只补两个族名"——补完只有 6 个键，对不上 10 行 | 明确"族表 = `SERVICE_ERROR_PREFIXES`（前缀）+ `ERROR_CODE_FAMILIES`（按操作收窄）"；`ERROR_CODE_FAMILIES` 要补到哪几个键逐条列出，或把 §4.6 表改名为"前缀清单"，与代码常量分开 |
| M3 | §4.4 第 352 行 | `session/closing` 在 `main` 不存在，也不在 §4.6"新增码（10 个，全部进 host 族）"里 | 要么改用既有码（例如 `session/validation-failed` 或 `session/close-failed`），要么把 `session/closing` 写进新增码清单并说明族归属 |
| M4 | §3.1 第 96/102–103 行 | 声称"字段名与枚举值照抄 UI 规格 §4.0.1，一个字不改"，但 `project` 上限 UI 是 64、本文 512；`name` UI 是 trim 后 0–40、本文 1–40 | 直接写"这是对 UI 规格的修订"并给出理由（512 沿用 `MAX_PROJECT_KEY_LENGTH`），或在 v2 对齐 UI 的 64；`name` 允许空串视同缺省（与 §3.5 兜底一致） |
| M5 | §4.4 第 349 行 | `scope: {level?, project?}` 与 `main` 的 `{level, projectKey}` 字段不同（`resolveScope` 用 `projectKey`），且丢掉了 `SCOPE_LEVELS` 的第三级 `session` | 统一词汇：`{level, projectKey}`；或明确"对外用 project，内部转 projectKey"并写出转换；`level` 枚举 `global/project/session` 写全 |
| M6 | §4.4 第 351 行 vs E12 第 451 行 | `sessions.activate` 返回 `{active, unreadCleared}` 没写 `active` 类型；事件 E12 又是 `{id: string|null, unreadCleared}` | 返回写成 `{activeSessionId: string|null, unreadCleared:[…]}`，或明确 `active` 就是 id；两处同名同义 |
| M7 | §4.4 第 341 行、§4.7 第 530 行、§4.3 | `host.window.show` 假设主机知道窗口是否存在，但 §3.2 主机字段里没有窗口/壳连接状态，§4.3 也没写"壳先拉主机"与"主机自动拉壳"如何避免双壳 | 补一个 `shell.attached` 客户端登记或 `window` 字段；写清谁拉起谁（人双击壳时主机不拉壳；代理拉主机后 `host.window.show` 只拉一次） |
| M8 | §4.2 第 266/273 行 | 从 `opening` 进 `closing` 后关闭失败，T11 的"取关闭前状态"没有 `open/error` 可取（B2 的同源问题） | 写死 `closing(from opening) → error`，并给 `session.error` 的码（`session/close-failed` 已有） |
| M9 | §4.4 第 401 行 | `logs.prune` 的 `dryRun` 做什么没写；返回字段 `projects`/`failed` 不是 `main` 的 `prune()` 返回（`prune()` 返回 `scanned/deleted/keptActive/keptUnfinished/keptRetained/crashed/evicted/removed/freedBytes/projectBytes/capacityBytes/overCapacityBytes/errors/days/dryRun`） | 写清返回映射；`dryRun:true` 时是否计数 `deleted`；`projects` 从哪来 |
| M10 | §4.3 第 322 行 | S4"全部收尾（或 60s 上限）→ 停 HTTP/WS"：60s 到时还有会话没关，是否仍 `stopped`、是否记 `failed`、是否发 `host.stopped` 都没写 | 写死"60s 到点：未关会话记 `closing` 中断，`host.stopped{reason:'shutdown-timeout'}`，进程仍 exit 0"或反向（exit 非 0） |
| M11 | §4.4 第 364–365、387 行；§4.5 | `serial.snapshot` 的 `source`/`kind` 枚举没给；`ssh.snapshot` 的 `rows:[…]` 形状没给；`serial.read` 的 `dropped` 是布尔还是数字没写；订阅建立后首帧顺序只在 §4.8 写 | 补齐枚举/形状；`/events` 首帧规则写进 §4.5 |
| M12 | §6 第 646 行 | 审计要求"每次会话打开/关闭/改名/agent 写入/守卫拦截/烧录/退出主机一行"，但落点是"现有 `SshAuditLog`（`ssh-audit.json`）"——串口打开/改名/退出主机没有 SSH 审计可写 | 明确审计存储（扩 `ssh-audit.json` 还是新增 `audit.json`），写出 `actor` 与 `openedBy` 的映射；`openedBy` 的 `cli→agent` 与审计 `actor=cli` 的关系 |
| M13 | §4.4 第 368 行 vs 第 377 行 | 写"沿用 `parseSerialOpenOptions` 的词汇，一个字段都不新增"，但下面表里有 `name`（U1 批准后还会出现在 MCP）、`project`/`agent`；`parseSerialOpenOptions` 里没有这三个 | 改成"新增可选 `name`；`project`/`agent` 由调用方传入，不进 `parseSerialOpenOptions`"，并把 `name` 的校验写死 |

### 3.3 建议（不影响通过）

1. §4.6 第 494–497 行"补族名带来的两处可见变化"里，第二处要求 `client-src/lib/error-copy.js` 至少六条；建议把清单变成表格（码 → 文案 key → 测试名），避免实现时漏。
2. §4.3 L2 用 `ESRCH` 描述 Windows 上的 pid 判死（Windows 没有 POSIX 信号语义）；建议直接写"现有 `isProcessAlive` 的判据"，别出现 `ESRCH`。
3. §4.4 `serial.flash` 参数写"…现有 flash 参数"，建议补一句"完整字段以 `host/flash-tool.js` 的 `PARAMETERS` 为准"，以免被读成可以自由发挥。
4. §4.7 `serial_open` 结果里的 `kindHint` 与 §3.8 的说明重复，建议只在一处出现。
5. §9.3 新增测试清单建议补"事件与动作同源"（§4.5 第 456 行）的断言：内部重连必须发事件，防实现只在动作里补发。
6. 行数描述（如 `serial-session` 1921、`serial-service` 1240）与 `main` 当前文件行数有出入（`main` 是 2024 / 1263），建议改成"数量级"或删掉，避免评审用行号对不上。

### 3.4 三项裁定的 v2 落地（不要求现在改文档，只需 v2 写进去）

| 项 | 裁定 | 文档现状 | v2 要写什么 |
|---|---|---|---|
| U1 | 批准：`serial_open`/`ssh_open` 加可选 `name`，只加不改；`project` 仍由代理按作用域给 | §4.4 `serial.open` 已有 `name`（第 377 行），`ssh.open` 也有（第 384 行）；但 §3.5 第 162 行写"MCP 9 工具没有 `name` 参数，必是这条"，§4.7 参数表（第 507/511 行）也没有 `name`；§9.1 第 8 项把参数名冻结 | §4.7 两张参数表加 `name?: string`（1–40、去控制字符）；§3.5 第 162 行改成"没给才兜底"；§9.1 第 8 项注明"v2 唯一的加参：可选 `name`，向后兼容"；工具描述补一句；`project` 不进 MCP 参数（代理注入），在 §4.7 参数映射注明 |
| U5 | 批准：三步幂等迁移 | §3.6 已写，哈希核对正确 | 附录 U5 状态改"已批准"；§3.6 第 3 步注明标记只在步骤 1/2 成功后写；补"旧、新目录同时存在"的分支（只告警、跳过改名，保留期清旧档）；§3.6 列表补 `ssh-key-secrets.json` 是否含 projectKey 的判定（结论：不含，保持不动） |
| U7 | 不批：MCP 不新增烧录工具，烧录仍由 CLI 发起，界面只呈现状态 | §R8 第 665 行已一致；§4.4 `serial.flash` 是主机动作，CLI 可用，MCP 9 工具不含它 | 附录 U7 状态改"不批"；§9.1 第 3 项附近加一句"烧录动作面存在，但 MCP 面永不开第 10 个工具；界面只读状态"；§4.4 `serial.flash` 的消费方写成 CLI/壳，不写 MCP |

### 3.5 已核对通过、值得保留的部分

- 38 个动作、15 个事件、10 个 host 新码的**数量**自洽（3+6+5+8+4+12；E1–E15；§4.6 新增码 10 行）。
- 迁移哈希：`a9ddcf91ce0131e2 → 770a5f097cd8e61e` 与 `sha256(key).slice(0,16)` 完全一致；`log-archive.js` 的目录规则一致。
- 存储布局与 `main` 一致：`%USERPROFILE%/.dsh/storages/io-workbench/{logs,ssh}`；`ssh/` 下 5 个文档名与 `ssh-storage.js` 一致（`ssh-profiles.json`、`ssh-host-keys.json`、`ssh-audit.json`、`terminal-archives.json`、`command-guard.json`）。
- MCP 9 个工具的名字、必填项、可选参数与 `mcp-server` 分支 `TOOLS` 完全一致（含 `dataBits`/`stopBits`/`parity`、`maxBytes`/`waitMs`、`timeoutMs`、`cursor`），不是凭空写的。
- `SERVICE_ERROR_PREFIXES` 现状与 §4.6"补 host/logs 两个前缀"一致（`main` 只有 7 个前缀）。
- T1–T12 除 B2/M8 外都有触发、目标、事件、发送方；主机生命周期 L1–L5/S1–S5 覆盖崩溃、锁尸、双启动、接管三条件。
- 私有快通道边界（只指流、不进 MCP/事件面）写死，且 G1 禁止壳 import `serialport`/`host/*transport*`，与"壳不得碰设备"一致。

## 4 复核方式与验收建议

v2 提交后，用下列命令/断言复核，再决定是否放行：

```sh
# 1. 数量与命名
git show <v2>:deliverables/U-standalone-host-tech-spec.md | grep -c '^| `[a-z]'   # 动作行自洽
git show <v2>:deliverables/U-standalone-host-tech-spec.md | grep -n '六条非法迁移\|只减不增\|host/validation-failed\|session/closing\|kindHint'

# 2. 真实 main 对照
git ls-tree -r --name-only main -- host/
git show main:host/rpc.js | grep "method:"
git show main:host/session-registry.js | grep -n "frozen\|written once"
git show main:host/session-origin.js
git show main:host/log-archive.js | grep -n "async prune"

# 3. MCP v0 对照
git show mcp-server:scripts/mcp-server.mjs
git show mcp-server:scripts/mcp-host-adapter.mjs

# 4. 迁移键
node -e "const c=require('crypto');for(const k of ['io-workbench-default','uncategorized'])console.log(k,c.createHash('sha256').update(k).digest('hex').slice(0,16))"
```

放行标准：
1. B1–B9 全部关闭，尤其 B2 的状态表能逐行转成测试（`test/session-state.test.mjs` 的表在文档里就能复现）。
2. MCP 差异表里每一行标清"减/加/改名"和 breaking，`protocol` 是否升级有明确答案；U1 的 `name` 写进 9 工具表且只作为可选参数。
3. §8 的复用/重写/退役覆盖 `main` 的 47/47 个 host 模块；`session-origin.js` 有归属；`sessions.rename` 的 `name` 有归属。
4. 12 个沿用动作都带 params/returns/errors/idempotency，或明确"以 main 某函数为唯一契约"并给函数名。
5. `host.status`/`sessions.list` 的 scope 规则一致，MCP 面按项目过滤。

本次评审只新增本报告，没有改动代码或提交；`git status` 里除本报告外无其他改动。
