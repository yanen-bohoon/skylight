# 《独立主机 + 桌面壳 + MCP 面》技术方案 v2 复评报告

- 复评对象：`deliverables/U-standalone-host-tech-spec.md`，提交 `3874fc4`（928 行；本提交只改这一份文件）
- 上一轮：`b435e90` 评审 🔴（9 阻塞 / 13 必修），报告见同目录 `U-standalone-host-tech-spec-评审报告.md`（未跟踪）
- 比对基线：`main` `b8ebce2`、分支 `mcp-server`、`shell-ui-design` 的 `U-shell-ui-spec.md`
- 评审方式：只读 + `git show` / `git ls-tree` / `git grep` 对照真实 `main` 与 `mcp-server`；未改代码/文档、未提交、未 push
- 评审员：严过关｜日期：2026-12-13

## 1 结论

**🟡 有条件通过（尚未达到可冻结；v2.1 关闭 K1–K3 后可复评放行）。**

- **B1–B9**：4 条闭环（B1、B4、B5、B9），2 条部分（B2、B6），**3 条未闭环**（B3、B7、B8）。
- **M1–M13**：9 条闭环，4 条部分（M5、M7、M10、M12）；没有"补了字但语义没定"的情况，问题集中在残留交叉引用。
- **U1/U5/U7**：全部落地，写法可执行。
- **3 个新阻塞**：
  1. **K1** `kind` 在会话投影里被同时定义成 `serial|ssh`（§3.1 第 135 行）和串口芯片分类 `native|bridge|unknown`（第 150 行），同一层扁平对象出现两个 `kind`；§3.8 第 254 行"会话种类不进投影"又否认前者。这是 JSON 键冲突，不是措辞问题。
  2. **K2** §4.4 F 表三个沿用动作的**返回形状与 `main` 不符**，且其中一个会直接丢 UI 字段：`ssh.profiles.list` 写成 `{profiles}`，`main` 是 `{profiles, hostKeyChanges, hostKeyPolicy}`，`client-src/model/ssh-profile-model.js` 第 124 行读的正是 `value.hostKeyChanges`；`ssh.profiles.delete` 写成 `{deleted, profileId}`，`main` 是 `{id, deleted, keyId, keyCleanup, keyDeleted, keyRetained}`；`ssh.profiles.audit` 写成 `{entries}`，`main` 是 `{events}`。
  3. **K3** scope 没有授权：`host.status` / `sessions.list` 接受任意客户端的 `{level:'global'}`，`logs.read` / `logs.prune` / `ssh.profiles.*` 直接接受调用方给的 `projectKey`；`main` 的 caller-scope 是从 DSH Session 推导、明确不信任 payload 里的 projectKey。按 v2 实现，任何持 token 的 agent/CLI 都能跨项目读日志、甚至 `logs.prune` 删别的项目。
- **39 个动作的计数成立**，多出的不是重复计数：38 − `ssh.archive.list` + `ssh.archive.now` + `ssh.profiles.audit` = 39（详见 §2.4）。
- 报告路径：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\host-arch\deliverables\U-standalone-host-tech-spec-复评报告.md`

> 说明：本报告只复评这一份文档；不属于该文档的口径没有纳入结论。

## 2 逐条闭环

### 2.1 B1–B9

| 项 | v2 落点 | 结论 | 说明 |
|---|---|---|---|
| B1 参数错码二名 | §4.4 第 400 行、§4.6 第 562 行 | ✅ 闭环 | 参数错只剩 `session/validation-failed`；`host/validation-failed` 只作"已删除"的说明性出现；新增码 9 行核对一致 |
| B2 状态机与 6 条非法迁移 | §4.2 第 316–331 行、§9.3 第 873 行 | 🟡 部分 | T11b（`closing(from opening)→error`，码 `session/close-failed`）已补；I1–I6 六行都有 from/to/返回码，能直接转测试。但"恰好 6 条"不成立：`closed→closing`、`closed→error`、`open→closed`、`error→closed` 也是非法迁移却不在表里（见 §3.3 N10） |
| B3 MCP 差异与协议版本 | §4.7 第 595–639 行、§9.1 第 853 行 | ❌ 未闭环 | D1–D9 逐行标了加/减/改名/breaking，`warnings` 保留恒 `[]`，`host-unauthorized` 单列，这些成立；但 K1 的 `kind` 冲突使"`kind` 保留原名"无法实现；且"`protocol=2`"是主机协议版本，不是 MCP 的 `initialize.protocolVersion`（见 §3.2 N2） |
| B4 归档映射 | §4.4 第 472–477 行 | ✅ 闭环 | `ssh.archive.get ↔ /archive`、新增 `ssh.archive.now ↔ /archive-now`、删除 `ssh.archive.list`，返回/错误/幂等逐条有；`archive-now` 的返回与 `main` 的 `{archived, sessionId, name, lines}` 完全一致；可见性按归档自己的 projectKey 判，与 `main` 一致 |
| B5 session-origin | §8.1 第 795 行、§3.1 第 139 行 | ✅ 闭环 | `host/session-origin.js` 补进复用清单；channel 映射 `shell→panel→human`、`mcp→tool→ai`、`cli→cli→ai` 与 `originForChannel` 一致；L0 名单不动也写清了 |
| B6 rename 的 name 归属 | §3.1 第 156 行、§4.4 第 419/423 行、§8.1 第 799 行 | 🟡 部分 | 三处都指向 `session-registry` 的 `#names` / `setName` / `nameOf` / `nextFallbackName`，归属一致；但 §3.1 说"`listSessions` 用 `registry.nameOf(id)` 投影 `name`"，而 `listSessions` 在 `host/serial-service.js`，§8.1 第 798 行仍把该文件列为"原样复用"；谁从 actions 拿到 registry 调 `setName` 也没写（见 §3.2 N1） |
| B7 沿用动作逐条契约 | §4.4 F 第 483–495 行 | ❌ 未闭环 | 11 行都有 params/returns/errors/幂等列，形式达标；但 K2 三处返回与 `main` 不符，`ssh.guard.set` 的 `{guard patch}` 不是字段级，`ssh.hostkey.changes` 漏了 `profileId?`/`limit?` |
| B8 host.status scope | §4.4 A 第 406 行、B 第 416 行、§4.7 第 605 行 | ❌ 未闭环 | 参数与 MCP 映射写了，`sessions` 也按同一 scope 过滤；但 K3：`global` 与 `projectKey` 由客户端自报且没有授权，过滤可被绕过，B8 的目标（跨项目不泄漏）没有真正成立 |
| B9 since > head | §4.5 第 512 行、§4.8 第 677 行 | ✅ 闭环 | 规则 2 写死"`since` 缺省、早于环底、大于 `head` → 只发 reset、不回放"，规则 3 写回放区间；E14 的 data 少 `head` 是表格残留（N8），不影响规则 |

### 2.2 M1–M13

| 项 | v2 落点 | 结论 | 说明 |
|---|---|---|---|
| M1 host 族事实 | §4.6 第 556 行 | ✅ | 明说 `host/*` 是新增、`host/project-scope`/`host/terminal-keys` 是生成区 id 不是码；删掉了错误举例 |
| M2 前缀与族键拆开 | §4.6 第 540–543 行 | ✅ | `SERVICE_ERROR_PREFIXES`（7+2）与 `ERROR_CODE_FAMILIES`（4+2）分开，只新增 host/logs 两个键，与 `main` 一致；`cli/` 行放在"前缀清单"表里又写"不进清单"，是排版瑕疵 |
| M3 关闭中改名 | §4.4 第 419/423 行 | ✅ | 改用 `session/validation-failed`；全文 `session/closing` 只剩 §0.1 的说明性提及 |
| M4 UI 字段修订 | §3.1 第 130/137 行 | ✅ | `name` 0–40（输入）/1–40（存储）、`project` 512 都标成"对 UI 的修订"并给了理由；`project` 512 是产品级约束变更（见 §3.3 N21） |
| M5 scope 词汇 | §4.4 第 416 行、§4.7 第 605 行 | 🟡 | scope 统一成 `{level, projectKey}`，三级都写了；但 §3.7 第 246 行仍写 `logs.prune {project:'uncategorized'}`（N9）；`level:'session'` 在主机侧没有语义（N3） |
| M6 activate 返回 | §4.4 第 418 行、E12 第 531 行 | ✅ | `{activeSessionId, unreadCleared}` 两处同名同义 |
| M7 谁拉壳 / 窗口模型 | §3.2 第 167 行、§4.3 第 384–390 行、§4.4 第 408 行 | 🟡 | `host.shell{attached,pid,windowOpen}`、`--shell=never / auto` 与"谁 spawn 谁"写清了；但 `shellPid/window` 自报没有进 `/events` 查询串或启动序列（N4），proxy 拉主机后再调 `host.window.show` 有双壳竞态（N5） |
| M8 closing(from opening) | §4.2 第 317 行 | ✅ | T11b 与 `session/close-failed` 写死，E8 也把 T11b 列进触发 |
| M9 logs.prune 返回 | §4.4 第 470 行 | ✅ | 返回改成 `prune()` summary，`projects`/`failed` 明确不存在，`dryRun` 只计数；`SerialLogArchive#prune()` 的 `#` 记号不对（N15） |
| M10 60s 到点 | §4.3 第 380 行 | 🟡 | `host.stopped{reason:'shutdown-timeout'}`、exit 0 写了；但"剩余会话记关闭中断、能发 `session.error` 的发一条"与 T 表没有对应迁移（`closing(from open)→error` 未定义），E2 也没有失败数（N11） |
| M11 snapshot / 首帧 | §4.4 第 432/454 行、§4.5 第 512 行 | ✅ | `source/kind/direction` 枚举与 `dropped:number` 补齐；`ssh.snapshot` 形状对齐 `screenPayload`（漏了可选 `maxRows/maxChars`，N14）；E14 缺 `head`（N8） |
| M12 审计与守卫 | §6 第 761–763 行、§2.1/§2.2 第 88/105 行 | 🟡 | `host-audit.json` + 字段 + 三者关系 + `ssh.write/exec` 过守卫都写死；但 §5 第 732 行说"壳读 host-audit"，与 G1 第 117 行（壳只能 import protocol/operation-result）冲突，且 39 个动作里没有读审计的动作（N6） |
| M13 serial.open 说明 | §4.4 第 435 行、第 444–445 行 | ✅ | 明确"新增可选 `name`；`project`/`agent` 不进 `parseSerialOpenOptions`"，字段表对得上 |

### 2.3 U1 / U5 / U7

| 项 | v2 落点 | 结论 |
|---|---|---|
| U1 加可选 `name` | §4.7 第 607/611 行（两张参数表都加了 `name?`）、第 629 行 D1、§9.1 第 853 行、§3.5 第 198 行、附录 A 第 898 行 | ✅ 落地：`project` 仍由代理注入（第 601 行），`name` 是 v2 唯一加参，标了向后兼容 |
| U5 三步迁移 | §3.6 第 214–220 行、附录 A 第 902 行 | ✅ 落地：标记只在 1/2 成功后写、旧新目录并存只告警跳过、`ssh-key-secrets.json` 不动；哈希核对一致 |
| U7 不批烧录工具 | §4.4 第 433 行、§9.1 第 848 行、R8 第 781 行、附录 A 第 904 行 | ✅ 落地：MCP 永不开第 10 个工具，烧录只由 CLI/壳消费 |

### 2.4 39 个动作的计数与 4 个动作抽样

**计数**：v2 = A3 + B6 + C5 + D8 + **E6** + **F11** = 39。相对 v1（A3+B6+C5+D8+E4+F12=38）：

- `ssh.archive.list` 删除：−1；
- `ssh.archive.now` 新增：+1；
- `ssh.archive.get` 从 F 表移到 E 表：只是归类移动，不增不减（F −1 / E +1）；
- `ssh.profiles.audit` 新增映射：+1。它是 `main:host/rpc.js` 里真实存在、v1 漏掉的第 24 个端点（26 个端点里另外两个是显式退役的 `session/current`、`ssh/terminal/active`），不是重复计数。

净变化 38 − 1 + 1 + 1 = **39**；动作名去重后 39 个，无重复行。**结论：计数成立；多出来的是 `ssh.profiles.audit`。**

| 抽样 | 参数 | 返回 | 错误 | 幂等/并发 | 判定 |
|---|---|---|---|---|---|
| `sessions.rename`（第 419/423 行） | `{sessionId, name}`，trim 1–40、去控制字符、空串拒绝 | `{session}` | not-found、validation-failed（closing 时） | 同名重复成功不发事件；与 close 单飞 | 🟡 可写：name 存 `registry.setName`；但投影改 `serial-service.listSessions`（N1），action 拿 registry 的路径没写 |
| `ssh.archive.now`（第 473 行） | `{sessionId}` | `{archived:true, sessionId, name, lines:<number>}` 与 `main` rpc 的返回逐字段一致 | session/not-found、ssh/archive-unavailable、ssh/archive-failed | 写；不关会话；同 sessionId 覆盖同一条记录 | 🟡 可写；"幂等"应改成"同 sessionId 覆盖、不新增记录"（每次 `closedAt` 会变，N16） |
| `host.status`（第 406 行） | `{scope?: {level, projectKey}}` | `{host:{...,shell}, sessions}`，`sessions` 按 scope 过滤 | —（scope 非法走统一 validation） | 幂等；读 | 🟡 可写 global/project；`level:'session'` 无定义（N3），`shell.pid/windowOpen` 无上报通道（N4） |
| `logs.prune`（第 470 行） | `{projectKey, days?, maxBytes?, dryRun?}` | `prune()` summary 全字段列出，`projects`/`failed` 明确不存在 | session/prune-refused、logs/* | 幂等；永不删活动会话；`dryRun` 只计数 | 🟡 可写；但 `projectKey` 由客户端给且无授权（K3），§3.7 仍写 `project`（N9） |

## 3 新发现与定位（节/行）

### 3.1 新阻塞（3 项）

**K1 `kind` 一个字段两种语义，契约无法实现（§3.1 第 135/150 行、§3.8 第 254 行、§4.7 第 607 行）。**
§3.1 把 `kind: 'serial'|'ssh'` 列为会话 11 个冻结字段之一（第 135 行）；同一节"端点字段"的 serial 行又把 `kind: 'native'|'bridge'|'unknown'` 列出（第 150 行），两者都是同一个扁平对象的字段。§3.8 第 254 行说"会话种类只用 `SESSION_KINDS` 在主机内部判断，不进投影"，但 §3.1 的返回示例第 410 行又明写 `"kind":"serial"`，同一句话既否认又使用。MCP `serial_open` 结果里的 `kind`（第 607 行）因此也不知道是会话种类还是芯片分类（v0 是芯片分类）。这是硬冲突，v2 的"保留原名"路线无法同时满足 UI 的 `session.kind` 和 MCP 的旧字段。
**修法（二选一，必须写进 D 表）**：(a) 投影统一 `kind=serial|ssh`，芯片分类改名 `kindHint`，在 §4.7 D 表加一行"改名/breaking"，由已升的 `protocol=2` 承接；(b) 动作面把芯片分类叫 `kindHint`，在 `host/mcp-face.js` 对 MCP 结果映射回 `kind`（MCP 面保持 v0 字段），§3.8 与 §4.7 同改。

**K2 三个沿用动作返回形状与 `main` 不符，且会丢 UI 字段（§4.4 F 第 486/489/492 行）。**
`main:host/ssh-profile-service.js` 的 `list()` 返回 `{profiles, hostKeyChanges, hostKeyPolicy}`（`rpc.js` 的 `ssh/profiles/list` 原样透传），`client-src/model/ssh-profile-model.js` 第 124 行读 `value.hostKeyChanges`，`model-normalizers.js` 第 203 行读 `hostKeyPolicy`；照 v2 的 `{profiles:[…]}` 实现，迁移后"主机密钥变更提示/策略"直接消失。`delete()` 返回 `{id, deleted, keyId, keyCleanup, keyDeleted, keyRetained}`，v2 写 `{deleted:true, profileId}`；`audit` 的 rpc 返回 `{events:[…]}`，v2 写 `{entries:[…]}`。F 表自己声明"字段名照抄 `main` 的 `validate*Payload` 与各 case 返回值"（第 481 行），这三行没有做到。
**修法**：改成 `{profiles, hostKeyChanges, hostKeyPolicy}`、delete 照抄 store 结果、audit 改 `{events}`；或者统一写"以 `ssh-profile-service.list/delete` 与 `rpc.js` 对应 case 为唯一契约"并给函数名。

**K3 scope 没有授权，B8 的跨项目过滤可被绕过（§4.4 第 406/416/470/481 行、§8.2 第 816 行）。**
`main` 的 `logs/prune` / `logs/read` / `logs/sessions` 走 `strictLogScope()`：必须带 `dshSessionId`，从 Host 自己的 session store 推导 project，payload 里的 `projectKey` 与推导值不一致就直接拒绝（`session/scope-required`，文案明确写 "a projectKey from the payload is not trusted"）。v2 取消 DSH 会话后改成 `{projectKey}` 入参（第 470/469 行），没有任何等价校验；`logs.prune` 因此可以跨项目删日志。`host.status` / `sessions.list` 的 `{level:'global'}` 也没有限制给 `client.kind='shell'`，任意持 token 的 agent/CLI 在 `/rpc` 里自带 global 就能拿全机会话。§8.2 第 816 行只保留了"缺省 = 默认项目"，把"不信任自报"这一半丢了。
**修法**：`level:'global'` 只允许 `client.kind='shell'`（其他回 `session/scope-required` 或统一 validation）；`projectKey` 改由代理/CLI 的进程身份注册后由主机校验（或明确写成"客户端自报、仅防误用"并补威胁模型）；`logs.prune` 至少要求 `client.kind='shell'`。补三条测试：MCP 客户端带 global 被拒、CLI 带别的 projectKey 被拒、`logs.prune` 跨项目被拒。

### 3.2 必修（不阻塞，但 v2.1 应一起改）

| # | 位置 | 问题 | 修订 |
|---|---|---|---|
| N1 | §3.1 第 156 行 vs §8.1 第 798 行 | `name` 的投影在 `serial-service.listSessions`，但 §8.1 把 `serial-service.js` 列为原样复用；actions 怎么拿到 registry 调 `setName` 也没写 | 把 `host/serial-service.js` 标成"小改（投影 name + 暴露改名入口）"或说明 actions 持有 registry 的装配方式 |
| N2 | §4.7 第 597–599 行 | 把主机 `protocol=2` 叫成"MCP 面 protocol=2"：MCP 的 `initialize.protocolVersion` 是 `2024-11-05` 这类日期串（`mcp-server` 的 `PROTOCOL_VERSIONS`），不是整数 2；agent 端没有任何可见信号承接 D4/D6 | 写清 `protocol` 是主机版本；另给 MCP 可见信号（`serverInfo.version` 升版或 `instructions` 说明），或明确"MCP 不做版本协商、按运行时错误码适配" |
| N3 | §4.4 第 416 行、§8.2 第 816 行 | `level:'session'` 写"支持"，但 scope 类型没有 `dshSessionId`，`main` 的 session 级要靠 `meta.dshSessionId`，v2 又去掉 caller-scope 存储，主机侧无法判定 | 二选一：scope 只留 `global/project`；或加客户端会话标识字段并定义过滤规则与测试 |
| N4 | §3.2 第 167 行 vs §4.1 第 268 行、§4.8 第 658 行 | `shell.pid` / `windowOpen` 说由壳在 WS 握手查询串自报 `shellPid=`/`window=`，但 `/events` 请求只列 `since`/`client`，启动序列也没带这两个参数，实现出来永远是 `null/false` | 在 §4.1 `/events` 请求加 `shellPid`/`window`，§4.8 启动序列补上；或删掉这两个字段只保留 `attached` |
| N5 | §4.3 第 387–388 行、§4.7 第 644 行 | 代理拉主机（`--shell=auto`）时主机 ready 后会自动 spawn 壳，代理随后又调 `host.window.show`；壳尚未 attach 时 `attached=false`，`window.show` 会再 spawn 一次 → 双壳竞态 | 定义 spawn 去抖/锁（如主机在 spawn 决策时先置 `windowOpen=true`），或代理在 `--shell=auto` 路径不再调 `window.show` |
| N6 | §5 第 732 行 vs §2.3 G1 第 117 行、39 动作清单 | §5 说壳读 `host/host-audit.js`（归档弹层只读），G1 只允许壳 import `protocol.js`/`operation-result.js`；39 个动作里也没有读审计的动作 | 加 `host.audit.list`（则动作变 40，需改 §9.1）或删掉"壳读审计"的引用，只由动作写 |
| N7 | §8 第 807 行、第 838 行 | 自检"§8 覆盖 47/47"不成立：§8 正文覆盖 46/47，`host/operation-result.js` 只在 §4.6/§5 出现（它是 L0 且 v2 要改族表）；§8.4 又写"新增 6 个 host 模块"，而 §2.1 列出 7 个（多了 `host-audit.js`）；"4 个顶层目录"按 §2.1 只能数出 app/mcp/shell 三个 | 把 `operation-result.js` 写进 §8.1"小改"；6→7；顶层目录要么补第 4 个（如 `runtime/`）要么改 3 |
| N8 | §4.5 第 512 行 vs E14 第 533 行 | 规则 2 的 reset 帧是 `{sessions, projectKey, head}`，E14 的 data 只有 `{sessions, projectKey}`，客户端记不下 `head`，下一次 `since` 无法判断是否大于头 | E14 的 data 补 `head:number` |

### 3.3 小问题（随手改，不单独阻塞）

| # | 位置 | 问题 |
|---|---|---|
| N9 | §3.7 第 246 行 | 仍写 `logs.prune {project:'uncategorized'}`，与 §4.4 的 `projectKey` 不一致 |
| N10 | §4.2 第 320–331 行 | "恰好 6 条"不是全部非法边：`closed→closing`、`closed→error`、`open→closed`、`error→closed` 未列；要么补表，要么写"`closed` 为终态，来自 `closed` 的任何迁移都拒；I1–I6 为六条代表性用例" |
| N11 | §4.3 第 380 行 vs §4.2 T 表 | 60s 到点"能发 `session.error` 的发一条"：`closing(from open)→error` 没有合法迁移（T11b 只覆盖 opening 来源），要么补 T11c，要么写"不改变公开状态、只发 host.stopped"；E2 的 `{done,total}` 也没有失败数 |
| N12 | E15 第 534 行 vs `logs.prune` 第 470 行 | 事件字段 `failed` 在 summary 里不存在（summary 是 `errors` 数组）；写明 `failed = errors.length` 或改字段 |
| N13 | §4.9 第 710 行 | 说 `host.window.show` 是"唯一的三段式"，但 `ssh.profiles.*`、`ssh.archive.get/now`、`ssh.hostkey.changes` 都是三段式；改规则或改说法 |
| N14 | §4.4 第 454 行 | `ssh.snapshot` 漏了 `screenPayload` 的 `maxRows` / `maxChars` 可选字段；补上或写"其余字段透传" |
| N15 | §4.4 第 470 行 | `SerialLogArchive#prune()` 的 `#` 表示私有，实际是公开 `prune()`；改成 `prune()` |
| N16 | §4.4 第 473 行 | `ssh.archive.now` 的"幂等"过强：`record()` 每次按当前屏幕重建并写 `closedAt=Date.now()`，同 sessionId 覆盖但内容会变；改为"同 sessionId 覆盖、不新增记录" |
| N17 | §4.4 第 408 行 | `host.window.show {focus?}` 的 `focus` 没有消费者（主机不遥控窗口），删掉或写明忽略 |
| N18 | §4.4 第 417 行 | `sessions.get include:['snapshot']` 的 `snapshot` 形状仍未定义；指向 `session.getSnapshot()` 或删掉该选项 |
| N19 | §4.4 第 494 行 | `ssh.guard.set` 参数 `{guard patch}` 不是字段级；写"以 `validateGuardPatchPayload` 为唯一契约（`enabled.A/B/C/custom`、`custom`）" |
| N20 | §4.4 第 495 行 | `ssh.hostkey.changes` 漏了 `profileId?`/`limit?`（`main` 的 `validateHostKeyChangesPayload` 支持） |
| N21 | §3.1 第 137 行 | `project` 从 UI 的 64 改成 512 是产品级约束变更，不是文档对齐；U1/U5/U7 之外没有 owner 裁定，v2.1 应写"待 owner 确认"或改回 64 |
| N22 | §4.7 第 607/611 行 | `serial_open`/`ssh_open` 的结果列表像是 v0 投影的子集（v0 是 `{sessionId, ...session}` 全量透传）；写明"其余 session 字段透传"或补全 |
| N23 | §8.4 第 838 行 | "新增 6 个 host 模块"与 §2.1 的 7 个不一致（同 N7） |

## 4 复核命令输出与放行条件

### 4.1 本轮实际跑过的命令与结果

| 命令 / 断言 | 结果 |
|---|---|
| `git show --stat 3874fc4` | 只改 `deliverables/U-standalone-host-tech-spec.md`，253 insertions / 129 deletions |
| `git status --short` | 只有上一轮评审报告未跟踪，没有代码改动 |
| `git branch -r --contains 3874fc4` | 无远端包含，未 push |
| 动作行计数（`^\| \`域.动词\` \|`） | 39 行，去重 39 个；A3+B6+C5+D8+E6+F11 |
| 事件行计数（`^\| E\d+ \|`） | 15 行，E1–E15 |
| host 新码表（`^\| \`host/...\` \|`） | 9 行有效码（其余 3 行是 error-copy 与错误映射表的重复引用） |
| `git ls-tree -r --name-only main -- host/` | 47 个文件；§8 正文覆盖 46/47，漏 `operation-result.js` |
| `git show main:host/rpc.js \| grep "method:"` | 26 个端点；24 个有语义映射、2 个显式退役（`session/current`、`ssh/terminal/active`）；但文档只点名了 15 个，其余 11 个靠 §8.2"rpc.js 重写"推断 |
| 表格列数检查（忽略 `\|` 转义） | 51 个表格，0 个列数不一致（自检说 14 个，实际更多，结论一致） |
| 迁移哈希 | `sha256('io-workbench-default')[:16] = a9ddcf91ce0131e2`；`sha256('uncategorized')[:16] = 770a5f097cd8e61e`，与 §3.6 一致 |
| grep `六条非法迁移` | 只在 §9.3/验收的说明句出现（非矛盾） |
| grep `只减不增` | 0 次（已删） |
| grep `host/validation-failed` | 3 次，均在"已删除"说明中 |
| grep `session/closing` | 1 次，在 §0.1 的"不再出现"说明中 |
| grep `kindHint` | 1 次，在 §3.8 的"不新增"说明中 |
| `git show mcp-server:scripts/mcp-server.mjs` | 9 工具名/参数与 §4.7 一致；v0 `PROTOCOL_VERSIONS` 是日期串，不是整数 2 |

### 4.2 放行条件

v2.1 必须：

1. **K1** 二选一解决 `kind` 冲突（推荐 (b)：动作面 `kindHint`，`mcp-face` 对 MCP 映射回 `kind`，MCP 结果字段不变），并同步 §3.1/§3.8/§4.7。
2. **K2** 三个 `ssh.profiles.*` 返回改成 `main` 原样（`list` 必须包含 `hostKeyChanges`/`hostKeyPolicy`，`delete` 用 `id` + key 字段，`audit` 用 `events`），或逐条写"以某函数为唯一契约"。
3. **K3** 把 `level:'global'` 限制给 `client.kind='shell'`，`projectKey` 的信任边界写死并加三条越权测试；`logs.prune` 的跨项目删除必须被拒。
4. **N1–N8** 全部关掉，尤其 N6（G1 与壳读审计互斥）和 N7（§8 47/47 的自检口径）。
5. 抽样 4 个动作按 §2.4 的判定补齐（`sessions.rename` 的 name 投影/装配、`host.status` 的 session 级/壳字段、`logs.prune` 的 projectKey 授权、`ssh.archive.now` 的幂等措辞）。
6. 重跑本轮 §4.1 的计数、§8 覆盖、26 端点、grep、哈希与表格检查，结果写进 v2.1 说明。

**判定**：当前不能写"契约可冻结、可进入功能拆分阶段"；K1–K3 关闭并复评后，才可升为 🟢。

---

## 5 定点确认（v3，提交 `868d907`，item 48）

- 对象：`deliverables/U-standalone-host-tech-spec.md`（v3，997 行）；`git show --stat 868d907` 只含这一份文件（167 insertions / 98 deletions），工作区只有两份未跟踪报告，`git branch -r --contains 868d907` 为空（**未 push**）。
- 范围：**只核 §2 放行条件 1–6 对应的点**（K1/K2/K3、B2/B6 残留、§8、N 系列抽查、U9），不重开全文评审。
- 方式：只读 + `git show main:` / `git ls-tree` 逐字对照；未改代码/文档、未提交、未 push、未动 worktree。

### 5.1 结论

**🟡 契约整体收口成立，但有 4 条按文档字面无法实现/自相矛盾必须修，修完即可冻结（预计只改文档，不动契约结构）。**

- **K1 🟢** 关闭；**K2 🟡** 三条主字段全对，残留一族码与实现不符；**K3 🟢** 关闭（含可测断言）。
- **B2 🟢** 关闭（10 条非法边全枚举、可逐行转测试）；**B6 🟡** 三处归属一致，但「serial 侧 `name` 从哪读」漏了一条数据通路。
- **§8 🟢** 47/47 与 49/49 两个数字都实测成立，`operation-result.js` 已入且为小改。
- **U9 ✗** 仍写「待 owner 确认」（5 处），与协调人裁定「保持 512、不待 owner」不符。
- 计数与卫生全部成立（39 动作 / 15 事件 / 9 新码 / 52 表 0 列错），但文档自身有 4 处计数口径与正文矛盾（§7）。
- 四个必修（按严重度）：**A** `ssh.profiles.*` 新错误码族不成族（§4.6 与运行时判据冲突）；**B** `listSessions` 签名不带 `{scope}`，K3/§4.4 B 的 scope 过滤写不成；**C** 串口 `name` 没有读通路（B6 残留）；**D** `logs.prune` 缺省 = 全局、只给 root token 时能"清全部项目"，与写死的「缺省 = 默认项目」冲突。

### 5.2 K1 会话类型改名（🟢 关闭）

| 核对项 | 结果 |
|---|---|
| 全文 `kind: 'serial'\|'ssh'` 残留 | **0 处**（正则 `kind.*serial\s*\|` 无命中） |
| `sessionType` 覆盖 | §3.1 第 166/176 行（模型）、§3.1 第 187/189/191 行（端点字段）、§3.2 第 217 行（状态映射表头）、§3.5 第 240/244 行（兜底名与计数器）、§3.8 第 295 行（对齐表）、§4.4 A 第 464 行（返回示例）、§4.7 第 664/668/695 行（两个 open 结果 + D10）、§4.9 第 770 行（命名规范）、§6 第 821 行（审计字段）、§9.1 第 6 项、附录 A U8、变更记录 |
| 设备级 `kind: native\|bridge\|unknown` | 保留原名并**进投影**：§3.1 第 191 行（serial 端点字段）、§3.8 第 295 行（明写"不新增 `kindHint`"）、§4.4 第 464 行示例两个键并列 `"sessionType":"serial","kind":"native"`、§4.7 第 664/688 行 |
| MCP 映射 | D3（`kind` 不变）+ D10（新增 `sessionType`，标"加字段/非 breaking"）两行并存，语义不互相顶替 |
| 与 `main` 事实的一致性 | `main:host/serial-session.js` 的 `getInfo()` 只在 `kind !== 'unknown'` 时给 `kind`、另有 `chip`/`vendorId`/`productId`；文档 §3.1 第 191 行把 `kind` 列为 serial 端点字段时未写"可缺省"，`main` 的 `listSessions` 是"有则带"。**不算阻塞**（§3.1 第 191 行是字段清单），但实现时按 `main` 的省略规则更稳 |

结论：JSON 键冲突已消除，两个字段各表各义，投影/事件/审计/MCP 四处口径一致。**K1 关闭。**

### 5.3 K2 F 表与 `main` 逐字段对齐（🟡 1 处必修）

逐字对照 `main:host/rpc.js` + `host/ssh-profile-service.js` + `host/ssh-profile-store.js` + `host/ssh-command-guard.js`：

| 动作 | 文档（§4.4 F） | `main` 事实 | 判定 |
|---|---|---|---|
| `ssh.profiles.list` | `{profiles, hostKeyChanges, hostKeyPolicy}`；`hostKeyChanges` 最近 20 条、策略 `'dev-auto'` | `list()` 返回 `{profiles, hostKeyChanges: listHostKeyChanges({limit:20}), hostKeyPolicy:'dev-auto'}`，rpc 原样透传 | ✅ 逐字段一致（含 20 这个数字） |
| `ssh.profiles.delete` | 参数 `{projectKey?, profileId}`、返回 `{id, deleted, keyId, keyCleanup, keyDeleted, keyRetained}` | `profileStore.delete()` 返回同 6 键（`keyCleanup` 初值 `'skipped'`，之后 `retained` 或删钥）；`validateProfileDeletePayload` 只认 `profileId` | ✅ |
| `ssh.profiles.audit` | `{events:[…]}`，`limit` 默认 100、新→旧 | rpc `{ok:true, value:{events: await listAudit()}}`；`audit.list()` 做 `slice(-limit).reverse()` | ✅ |
| `ssh.guard.get` | `{guard:{…snapshot}}` | `{guard: commandGuard.snapshot()}` | ✅ |
| `ssh.guard.set` | 字段级 `enabled.{A,B,C,custom}` + `custom[]`；幂等"整份覆盖，未给的类保持原值" | `validateGuardPatchPayload` 同字段；`update()` 只覆盖给了的类 → 与"未给的类保持原值"一致 | ✅ |
| `ssh.hostkey.changes` | `{projectKey?, profileId?, limit?(1–500)}` → `{changes:[…]}` | `validateHostKeyChangesPayload` 同三键、`limit` 1–500；rpc 返回 `{changes: …}` | ✅ |
| `ssh.profiles.create/update/repair/rotate` | `{profile}` | 四个 case 都包 `{profile: …}` | ✅ |
| **错误码** | create/update/delete/repair/rotate 只列 `ssh/profile-*` / `ssh/key-*` | 都以 `profileServiceErrorCode()` 收敛：`serviceErrorCode(error, 'ssh/profile-operation-failed', SSH_PROFILE_ERROR_PREFIXES)`；存储层还会抛 **`ssh/profile-store-corrupt` / `ssh/profile-store-unavailable`**，`profiles.list` 另会抛 `ssh/audit-*` | 🟡 **不成族**（见 §7-A）：§4.6 写明"错误码族只来自族表"，但族表里 `ssh/` 是一整个前缀 → `ssh/profile-*`/`ssh/profile-store-*` 不是族；按 §4.6 的"族只来自族表 + 同一为什么只有一个码"落地，这一族码会被判违规或被迫改名，而改名又违背 F 表"字段/码照抄 main" |

结论：**K2 的三个主字段（list/delete/audit）与 guard、hostkey 全部对齐**，剩一族码需要文档改口径（改族表或改 F 表写"以 `SSH_PROFILE_ERROR_PREFIXES` 为唯一族"）。**K2 判 🟡，1 条必修。**

### 5.4 K3 scope 授权（🟢 关闭）

| 要点 | 落点 | 判定 |
|---|---|---|
| payload 里的 scope 不可信 | §4.1 第 320 行第 1 条"任何 `params` 里的 `scope`/`projectKey` 都只是提示…动作层不许拿它当过滤依据"；§4.4 第 454 行通用说明；§4.7 第 658 行"工具参数里没有 `project`/`agent`" | ✅ |
| 按调用方身份解析权威作用域 | §4.1 第 321 行"root token → `{level:'global'}`（只有壳）／项目级令牌 → `{level:'project', projectKey:注册时的 project}`（不可变）"；新增 `host/client-registry.js`（§2.2 第 139 行，`scopeOf(token)` 唯一授权点）；`POST /client/register`（§4.1 第 309 行）；§6 第 815/818/819 行 | ✅ |
| global 只给人类通道 | §4.1 第 322 行"非壳客户端求 `level:'global'`…→ `session/scope-required`"；§4.4 A 第 460 行；§6 第 819 行（`host.shutdown` 要 root **且** `kind:'shell'`） | ✅ |
| MCP/CLI 按代理作用域收窄 | §4.7 第 662 行（`serial_status` 的 `sessions` 只含令牌绑定项目）、§4.7 第 658 行（`--project` > 环境变量 > 代理 cwd） | ✅ |
| `logs.prune` / `sessions.list` / `host.status` / `serial_status` 用解析后作用域 | §4.4 A 第 460 行、B 第 470 行、E 第 523/524/525 行；§4.1 第 323 行明列"`host.status`、`sessions.*`、`serial.*`、`ssh.*`、`logs.*`、`ssh.profiles.*` 一律用解析后的作用域" | ✅ |
| 可测断言「代理传 B、身份绑 A → 只见 A」 | §9.3 第 938 行 `test/host-scope.test.mjs` 三条：① MCP 令牌求 global → `session/scope-required`；② **令牌绑 A、`params.projectKey=B` → 只能看到/操作 A，`B` 一律 `scope/scope-required`**；③ `logs.prune` 跨项目被拒 | ✅ 断言在文档里，且能直接写成用例 |
| `level:'session'` 退役 | §4.4 B 第 470 行"`session` 级已退役（N3）"；§0.1 N3；但 `main:host/project-scope.js` 的 `SCOPE_LEVELS` 仍是 `global/project/session`，`resolveScope` 仍吃 `dshSessionId`——文档说 `project-scope.js`"仅常量改名"，里外不一致 | 🟡（小，写进 §7-G） |
| 实现风险 | `actions.js`/`host-server.js`/`client-registry.js` 之间传「令牌」还是「解析后的 scope」**没有写接口**；`host/stream.js`/`ssh-terminal-stream.js` 被声明"一字不改"，但它们是否按 scope 过滤没有交代 | 🟡（§7-F） |

结论：**K3 关闭**（安全模型、唯一授权点、越权返回码、三条可测断言齐备）。剩余两条是实现级衔接，不推翻模型。

### 5.5 B2 / B6 残留

**B2 🟢 关闭**：§4.2 第 370 行给出「5 状态 20 条有向边 − 10 条合法边 = 10 条非法」，I1–I10 逐行有 `from/to/触发/返回码`。我逐行核过枚举自洽：合法边 = 自环 5 条（T6/T7 的 `open→open`、`closing→closing` 等）+ T2/T3/T4/T8/T9/T10/T11/T11b 的跨状态 5 条 = 10，余下 10 条正是 I1–I10。**T11b `closing(来自 opening)→error` + 码 `session/close-failed`** 在 T 表（第 365 行）、E8（第 582 行）、§9.1 第 7 项、§9.3（第 937 行"逐条被拒，一条一个用例"）四处一致。可直接转测试。遗留一处措辞：I7–I10 的"返回"用 `session/not-found`，但它们是"状态迁移被拒"而不是"id 不存在"，测试要断言的是"已关闭会话的任何写动作 → `session/not-found`"，这条语义建议在 I 表脚注写明（非阻塞）。

**B6 🟡 剩一条数据通路**：三处归属一致且写死——
1. `host/session-registry.js`：`#names` / `#endpointSeq` + `nameOf` / `setName` / `nextFallbackName` / `has`（§3.1 第 197 行、§3.5 第 240/244 行、§8.1 第 860 行）；
2. `host/serial-service.js`：`listSessions` 用 `registry.nameOf(id)` 投影 `name`、暴露 `renameSession`（§3.1 第 197 行、§8.1 第 857 行）；
3. 动作：`sessions.rename` 只调 `service.renameSession`，不摸 registry（§3.1 第 197 行、§4.4 第 477 行）。
**但第 2 条在 `main` 上缺一条读通路**：`main:host/serial-service.js` 第 192–215 行的 `listSessions` **只对 SSH 条目**从 `info.name` 透传 `name`；串口条目走 `SerialSession.getInfo()`，而 `main:host/serial-session.js` 的 `getInfo()` **根本不返回 `name`**。所以文档说的"`listSessions` 用 `registry.nameOf(id)` 投影 `name`"落地时，串口会话**必须**改 `serial-session.js` 的 `getInfo()`（或 `serial-service` 合成，而不是"投影"）。`ssh-terminal.js` 的情况相反：`main` 已在 service 侧用兜底名 `${user}@${host} · ${sessionId}`（第 625 行），与 §3.5 的 `${endpointBase} #${n}` 口径不同——文档没写这条替换点。**必修 B**，见 §7。

### 5.6 §8 覆盖与数字（🟢）

| 断言 | 实测 | 结果 |
|---|---|---|
| `git ls-tree -r --name-only main -- host/ \| Measure-Object -Line` | **49** | 与文档一致 |
| `git ls-tree -r --name-only b8ebce2 -- host/` | **47** | 与文档一致 |
| 49 个模块逐个在 §8 正文出现 | 逐个 basename 比对，**缺 0 个** | **49/49 成立** |
| 47 个模块逐个在 §8 正文出现在 | **缺 0 个** | **47/47 成立** |
| 新增两个（基线之后） | `host/log-persister.js`（§8.1 第 868 行）、`host/stream-paths.js`（§8.1 第 867 行），均"原样复用"并注明"基线之后 main 新增" | ✅ 已补 |
| `host/operation-result.js` | §8.1 第 859 行，"L0 **小改**（N7）：只补 `SERVICE_ERROR_PREFIXES` 的 `host/`、`logs/` 与 `ERROR_CODE_FAMILIES` 两个键；`failure()`/`serviceErrorCode()`/`operationErrorMessage()`/四个投影的签名与语义不动" | ✅ 入表且是"原样签名 + 加族" |
| 一处口径要注意 | 文档写"`operation-result.js` 原样复用"，但 §5、§4.6、§8.1 三处都要求**改**族表——"原样"指的是函数不重写。与实测一致，不算错，但自检说"原样复用"容易被读成"一字不改" | 提示，非阻塞 |

### 5.7 N 系列抽查（8 条落点）

| 项 | 落点 | 判定 |
|---|---|---|
| N2 | §4.7 第 652 行：`protocol` 是主机版本；`initialize.protocolVersion` 仍是日期串（`2024-11-05`/`2025-03-26`/`2025-06-18`，来自 `mcp-server` 的 `PROTOCOL_VERSIONS`）；agent 可见信号两条：`serverInfo.version` `0.1.0`→**`0.2.0`**、`instructions` 加一句。§9.1 第 8 项、验收第 3 条同口径 | ✅ **protocol=2 与 protocolVersion 日期串分开了，0.2.0 三处一致**。附带发现：文档**没给 v0 的 `serverInfo.version` 现值**（0.1.0 是新提的），实现时以 `mcp-server:scripts/mcp-server.mjs` 为准；这条不阻塞 |
| N4 | §4.1 第 310 行 `/events` 查询串加 `&shellPid=<pid>&window=open\|hidden`；§4.8 第 716 行启动序列"WS /events?since=0&client=shell&shellPid=<pid>&window=open"；§3.2 第 208 行消费方写清 | ✅ 三处闭合 |
| N5 | §4.3 第 441 行"代理在 `--shell=auto` 路径**不再调** `host.window.show`"；第 442 行"距上次 spawn 超过 30s 才 spawn 一次，30s 内只回 `spawned:false`"；§4.4 A 第 462 行、§4.7 第 702 行、R9 同口径 | ✅ |
| N6 | §5 第 790 行"审计只由动作写；**壳不读审计**…也不加'读审计'动作（N6）"；§2.3 G1 保持只允许 `protocol.js`/`operation-result.js` | ✅ 互斥解除，39 不变 |
| N8 | §4.5 第 588 行 E14 `data` 含 `head: number`；§4.5 规则 2（第 567 行）reset 帧 `{sessions, projectKey, head}` 与之一致 | ✅ |
| N11 | §4.3 第 434 行"到点**不改变任何会话的公开状态**…只记审计 `outcome:'abandoned'`…发 `host.stopped{reason:'shutdown-timeout'}`…exit 0"；§4.5 第 576 行 E2 `{done,total,failed}` | ✅（不再需要 T11c，与 T 表不冲突） |
| N12 | §4.5 第 589 行 E15 `failed:<number>` 并括注"**`failed = errors.length`**，summary 里只有 `errors` 数组" | ✅ |
| N13 | §4.9 第 768 行动作命名改为"`域.动词` 或 `域.子域.动词`"，并列举 `host.window.show`/`ssh.profiles.list`/`ssh.archive.get`/`ssh.hostkey.changes` 为三段式（不再说"唯一三段式"） | ✅ |
| N14 | §4.4 D 第 509 行 `ssh.snapshot` 参数 `{sessionId, maxRows?, maxChars?}`，与 `ssh-tool.js` 的 `screenPayload` 同名透传 | ✅ |
| N15/N16/N17/N18/N19/N20/N22 | 第 525 行 `prune()` 已去 `#`；N16 第 528 行改成"同 sessionId 覆盖、不新增记录；内容按当次屏幕重建，`closedAt` 会变"；N17 `focus` 已删（第 462 行）；N18 `include` 只剩 `['stats']`（第 471 行）；N19/N20 见 §5.3；N22 第 664/668 行"其余 session 字段透传" | ✅（全抽查的 13 条都找到落点） |

### 5.8 U9（project 长度）：仍写「待 owner」（✗）

协调人裁定「保持 512，沿用 main 的 `MAX_PROJECT_KEY_LENGTH`，UI 规格下次修订对齐」。文档实测 `git ls-tree` 之外的 5 处仍挂 owner：

| 行 | 现文 | 应改成 |
|---|---|---|
| 69 | §0.1 N21 行"`project` 上限 512 标 **「待 owner 确认」**" | 改成"512 已由协调人裁定（沿用 `MAX_PROJECT_KEY_LENGTH`），UI 规格下次修订对齐 512" |
| 168 | §3.1 第 3 条"这是产品级约束变更，**待 owner 确认**" | 删"待 owner"，写"已裁定" |
| 178 | §3.1 字段表 `project` 行"（**对 UI 规格 64 的修订，待 owner 确认**…)" | 同上 |
| 914 | §9.1 第 6 项"`project` 上限 512 待 owner 确认" | 改成"512（已裁定）" |
| 972 / 974 | 附录 A U9"**待 owner 确认**…需要 owner 吗：是（确认上限）" | 改成"已裁定：512"，列改"否" |

附带风险（非本轮裁定范围但建议一并写死）：`main` 的 `projectKeyProblem` 用 `trimmed.length > 512`，即 **≤ 512**；§3.1 写的是 `1–512 字符`，若按"至少 1、至多 512"实现就与常量口径差一位。建议写成"≤ `MAX_PROJECT_KEY_LENGTH`（512）"。

### 5.9 计数与卫生

| 检查 | 实测 | 结果 |
|---|---|---|
| 动作行 `^\| \`域.动词\` \|` | **39 行，去重 39 个**；A3+B6+C5+D8+E6+F11 | ✅ |
| 事件行 `^\| E\d+ \|` | **15 行，E1–E15 连续无缺号** | ✅ |
| 新增码表 | **9 行有效码**（`host/not-running`…`host/protocol-mismatch`）；其余 `logs/*` 5 行是 error-copy 表、`host/*` 2 行是 MCP 映射表、第 678 行 1 行也是映射表 —— 与"9 行"口径一致 | ✅ |
| 表格列数 | 52 张表，逐表逐行比对（忽略 `\|` 转义）**0 处列数不一致** | ✅ |
| grep 残留 | `host/validation-failed` 只在"已删除"说明（14/454/994 行）；`session/closing` 只在说明（25 行）；`kindHint` 只在"不新增"说明（295 行）；`ssh.archive.list` 只在"不存在"说明（17/532 行）；`只减不增` 0 次 | ✅ 与作者自检一致 |
| 迁移哈希 | `sha256('io-workbench-default')[:16] = a9ddcf91ce0131e2`、`sha256('uncategorized')[:16] = 770a5f097cd8e61e`（本地重算） | ✅ 与 §3.6 一致 |
| `git show --stat 868d907` | 只含 `deliverables/U-standalone-host-tech-spec.md`（+167/−98） | ✅ |
| 未 push | `git branch -r --contains 868d907` 空 | ✅ |
| 文档**自身**计数口径 | 见 §7-E：§0.1 与 §9.1 仍各有一条 v2 时代的旧说法 | 🟡 4 处 |

### 5.10 必修清单（4 条，全部是文档改字，不动契约结构）

**A（K2 残留，最高优先）`ssh.profiles.*` 的新错误码族不成族。**
§4.6 第 601–615 行把"族只来自 `SERVICE_ERROR_PREFIXES` 的前缀 + `ERROR_CODE_FAMILIES` 的键"写死，并明令"不许在动作处理里 `startsWith`"；但 F 表第 542–547 行给 create/update/delete/repair/rotate 列的是 `ssh/profile-*`、`ssh/key-*`、`ssh/bootstrap-*`，`main` 的 `profileServiceErrorCode()` 还按 `SSH_PROFILE_ERROR_PREFIXES` 收窄（存储层另有 `ssh/profile-store-corrupt`/`ssh/profile-store-unavailable`，`profiles.list` 还会抛 `ssh/audit-*`）。按文档字面，这 5 个动作的错误面**既不是族也不止三个码**。
*改法（二选一，推荐左）*：把 `ssh/profile-*`、`ssh/profile-store-*`、`ssh/key-*`、`ssh/bootstrap-*`、`ssh/audit-*` 作为**既有细分前缀**写进 §4.6 的"前缀清单"表（注明"`ssh/` 之下由 `SSH_PROFILE_ERROR_PREFIXES` 收窄，本方案不改"），并在 F 表每行补一句"错误码以 `profileServiceErrorCode()` 为唯一契约"；或 F 表只写"`ssh/*` 全族（判据见 `profileServiceErrorCode`）"。

**B（B6 残留 + K3 落地）`listSessions` 的签名与 scope 过滤写不成。**
`main:host/serial-service.js` 第 192 行的 `listSessions({ scope } = {})` **必须带 `{scope}`**（内部 `requireScope(scope)`，否则 `project-scope.js` 直接抛 "session lookups need a scope descriptor"）。文档三处把 `listSessions` 当"无参投影"说：§3.1 第 197 行"`listSessions` 用 `registry.nameOf(id)` 投影 `name`"、§4.1 第 323 行"`host.status`/`sessions.list` 用解析后的作用域"、§4.7 第 662 行"`serial_status` 的 `sessions` 只含令牌绑定项目"。要落地"按令牌作用域过滤"，必须写明**动作层把 `client-registry.scopeOf(token)` 的结果作为 `{scope}` 传给 `listSessions`**，而不是只筛动作返回的数组（后者需要在动作层认识会话字段，等于第二条过滤路径）。
*改法*：§3.1 第 197 行与 §4.4 A/B 各补一句"`listSessions({scope})` 的 `scope` 由 `client-registry` 给出；`host.status`/`sessions.list`/`serial_status` 都走这一条"。

**C（B6 残留）串口 `name` 没有读通路。**
`main:host/serial-service.js` 的 `listSessions` 只对 **SSH 条目**从 `info.name` 透传 `name`；串口条目的 `SerialSession.getInfo()`（`main:host/serial-session.js`）**不返回 `name`**。文档"`listSessions` 用 `registry.nameOf(id)` 投影 `name`"对串口会话没有落点。另外 `main` 的 SSH 兜底名是 `${user}@${host} · ${sessionId}`（第 625 行），与 §3.5 的 `${endpointBase} #${n}` 不同口径，文档没写这个替换点。
*改法*：§3.1 第 197 行把"投影"改成两条具体改动之一：① `listSessions` 对**两类条目**都在 service 侧合成 `name: registry.nameOf(id) ?? <兜底>`（推荐，`serial-session.js` 一字不改）；或 ② `serial-session.js` 的 `getInfo()` 也读 registry（则 §8.1 不能把 `serial-session.js` 写成"禁止复制/完全不动"）。同时补一句"`main` 的 SSH 兜底名 `${user}@${host} · ${sessionId}` 被 §3.5 的统一兜底名取代"。

**D（K3 + U6 自洽）`logs.prune` 的缺省作用域会变成"全项目"。**
§4.4 E 第 525 行写"`projectKey` 只在 root token 下采纳"，而壳是 **root token**：壳不传 `projectKey` 时，权威作用域是 `{level:'global'}`，`prune()` 会**清掉所有项目**（`pruneAllProjects` 的语义）。这与 §8.2 第 879 行写死的两条不变量"**缺省 = 默认项目（`uncategorized`）**"、"省略不等于全部"直接冲突，风险面是毁数据。
*改法*：写死"`logs.prune` 的作用域**永不为 global**：项目级令牌 → 绑定项目；root token 未给 `projectKey` → `uncategorized`；要给别的项目由壳显式传 `projectKey`"，并在 §9.3 加一条用例"root token 不传 `projectKey` → 只清 `uncategorized`"。

### 5.11 次级问题（不阻塞冻结，建议随 5.10 一起改）

| # | 位置 | 问题 |
|---|---|---|
| E | §0.1 第 15/16 行、§9.1 第 7 项 | v3 已把 B2/B3 改写，但 §0.1 的 v2 行仍写"**恰好 6 条**"、"`kind` **不改名**"、"MCP 面 `protocol` 升到 2"——与 §4.2 的 I1–I10、§3.8 的 `sessionType`、§4.7 的"主机 protocol"三处矛盾。它是历史修订记录，但正文与它冲突，容易被当成现行口径 |
| F | §4.2 第 370 行 | "合法边 10 条（T2、T3、T4、T5、T8、**T8′**、T9、T10、T11、T11b）"里 `T8′` 在 T 表不存在；T1（`无→opening`）、T6/T7（自环）也没算进去。算式结果对（10 条非法边），但枚举写法对不上表，转测试时会对不上号 |
| G | §4.4 B 第 470 行、§8.1 第 853 行 | 文档说 `level:'session'` 退役、"`project-scope.js` 仅常量改名"，但 `main` 的 `SCOPE_LEVELS` 仍含 `session`、`resolveScope` 仍吃 `dshSessionId`。要么写成"常量改名 + 留下一级无人使用的 `session`"（更保守），要么承认要改 `SCOPE_LEVELS` |
| H | §4.4 A 第 462 行、§4.7 第 677 行 | 主机内部 `host/start-failed` 在外层（代理拉主机失败）原先抛的是 `host/launch-failed`，§4.7 第 703 行仍写"失败（`host/launch-failed`）"；而错误映射表把 `host/start-failed` 映射成 MCP 码 `host-launch-failed`。两个名字在文档里混用，agent 侧按码判分支时会有一个漏出去，建议统一成"MCP 面只出现 `host-launch-failed`，主机面只出现 `host/start-failed`"并加一行说明 |
| I | §3.7 第 275 行 | `meta.json` 的字段清单写 `{sessionId, kind, path, …}`，这里的 `kind` 是落盘字段名（**不是**新增的 `sessionType`）；按 K1 的写法"全文会话种类叫 `sessionType`"，这里应该加注"落盘 `kind` 是历史字段名，不动" |
| J | §4.4 A 第 464 行 | `host.status` 的示例里 `"name":"COM3 #1"` 与 `agent:"agent"`/`openedBy:"agent"`、`project:""` 并存；`project` 为空串与 §3.1"空 = 未分类 / 主机写、令牌绑定"不一致（示例应给 `"uncategorized"` 或注明空串只出现在注册未给项目时） |

### 5.12 结论与放行条件

**🟡 仍需修订（4 条必修）。** 修订后按以下标准读一遍即可冻结，不必再重开全文评审：

1. **A** §4.6 或 F 表写清 `ssh.profiles.*` 的细分码族（§5.10-A）；
2. **B** `listSessions({scope})` 的调用路径写进 §3.1/§4.4（§5.10-B）；
3. **C** 串口 `name` 的读通路写死（§5.10-C）；
4. **D** `logs.prune` 永不为 global、缺省 = `uncategorized`（§5.10-D）；
5. **U9** 五处"待 owner"改成"已裁定 512"，并顺带把 `1–512` 写成 `≤ 512`（§5.8）；
6. **E/F** 两条计数口径顺手对齐（§5.11）。

上述 4 条必修都是**文档改字**：K1/K2/K3 的模型、39 动作、15 事件、9 新码、47/49 覆盖、I1–I10、三条越权断言都不需要动。**修完这 4 条 + U9，契约即可冻结、可进入功能拆分。**

---

## 6 v4 最终 5 点复核（提交 `7d45f16`，item 48）

- 对象：`deliverables/U-standalone-host-tech-spec.md`（v4，1051 行）；`git show --stat 7d45f16` 只含这一份文件（93 insertions / 39 deletions）；`git branch -r --contains 7d45f16` 为空（未 push、未合并）。
- 范围：**只核上一轮 §5.10 的 A–D、§5.8 的 U9、§5.11 的 6 条次级**，不重开全文。
- 方式：只读 + `git show main:` 逐字对照；未改文档/代码、未提交、未 push、未动 worktree。

### 6.1 结论

**🟡 4 条里有 3 条真关、1 条（A）改字方向对了但**引用了不存在的机制**；U9 与 6 条次级基本关，但有 1 条（E）只改了一半。**

- **A 🟡**：§4.6 第 653 行与 F 表第 572/587–593 行都按上一轮要求补了族，但**「五个细分前缀由 `SSH_PROFILE_ERROR_PREFIXES` 收窄」这句话与 `main` 不符**（见 §6.3）——机制名用错了，按字面实现会得出"这五个前缀根本不是族"的反结论。
- **B 🟢**、**C 🟢**、**D 🟢**：三处都按 §5 写死，且与 `main` 的事实一致。
- **U9 🟢**：`grep '待 owner'` = **0 处**；7 处全改 512，`1–512` → `≤ 512`（带 `trim` 后长度与"按名称长度不是字节"）。
- **6 条次级：5 关 1 半（E）**；另有 2 处**作者自报行号对不上**（F、迁移边数），见 §6.5。
- **计数与卫生全过**，**契约结构未动**（39 动作名、15 事件名逐个比对与 `868d907` 完全相同）。

### 6.2 A 族归属（🟡 1 条必修）

| 作者落点 | 实际 | 判定 |
|---|---|---|
| §4.6 第 653 行 `ssh/` 行登记五个细分族、由 `SSH_PROFILE_ERROR_PREFIXES` 收窄、`profileServiceErrorCode()` 为唯一契约 | 五族**名字**都真实存在于 `main`（实测 `ssh/profile-*`、`ssh/profile-store-corrupt/unavailable`、`ssh/key-*`、`ssh/bootstrap-blocked/cancelled`、`ssh/audit-unavailable/corrupt`）；`profileServiceErrorCode()` 也确实存在（`rpc.js` 第 179 行） | 名字 ✅ |
| §4.4 F 第 572 行总述 + 第 574–580 行五族表 | 与 F 表第 587–593 行逐行对得上 | ✅ |
| F 表第 587–593 行逐行"族"列 | 7 个动作都有族列 | ✅ |

**必修（A 残留）**：`main:host/rpc.js` 第 32 行是 `const SSH_PROFILE_ERROR_PREFIXES = Object.freeze(['ssh/'])` —— **只有一个元素 `'ssh/'`，不是五个细分前缀**。`serviceErrorCode()` 的实现是 `prefixes.some(prefix => code.startsWith(prefix)) ? code : fallback`，所以这五个细分族能透出来，**是因为 `'ssh/'` 这个粗前缀放行了所有 `ssh/*`**，不是因为"由五前缀收窄"。
文档第 653 行第 582 行把因果关系说反了，读者照字面会得出"`SSH_PROFILE_ERROR_PREFIXES` 只认这五个前缀，其余 `ssh/*` 会被降级"的错误结论（实际 `ssh/auth-failed`、`ssh/exec-failed` 等同样透出）。
**改法**：把"由 `SSH_PROFILE_ERROR_PREFIXES` 收窄成这五个"改成"`SSH_PROFILE_ERROR_PREFIXES = ['ssh/']` 是**粗放行**，五个细分族是 `main` 实际抛出的 `ssh/*` 码按语义分组的结果（不是运行时白名单）；判据仍是 `profileServiceErrorCode()` 的 fallback `ssh/profile-operation-failed`"。
另（非阻塞）：F 表 `ssh.profiles.list` 列的 `ssh/profile-list-failed` 在 `main` 里**只有 `ssh-tool.js` 第 866 行**抛（`serviceErrorCode(error, 'ssh/profile-list-failed')` 的 fallback），`rpc.js` 的 `ssh/profiles/list` 不会产出它。写着不致命（它属 `ssh/profile-*` 族），但"常见样本"这一列对 `list` 少一个准确来源。

### 6.3 B 作用域来源（🟢）

| 作者落点 | 内容 | 判定 |
|---|---|---|
| §3.1 第 217 行 | `listSessions({scope} = {})` 缺 `scope` 会抛（`requireScope()`）；动作层每次现取 `clientTokenOf(req)` → `clientRegistry.scopeOf(token)`；**不从 params 取、不跨请求缓存、不由动作层自己拼 `{level,projectKey}`、不交给服务层重算**；动作层不做二次过滤 | ✅ 与 `main:host/serial-service.js` 第 192 行（`listSessions({scope}={})` → `requireScope(scope)`）一致 |
| §4.1 第 346 行 | 同一值"既用于鉴权判定、也作为 `{scope}` 传给服务方法" | ✅ |
| §4.4 A 第 490 行 / B 第 502 行 / C 第 534 行 | `host.status`/`sessions.list`/两个 open 的返回都走同一条 | ✅（第 534 行把两个 open 的返回也收口到 `listSessions({scope})`，是正解） |
| §4.7 第 708 行 | `serial_status` 用本次令牌现取 | ✅ |
| §8.2 第 932 行、§9.3 第 991 行 | 装配断言"都调了 `listSessions({scope})` 而非事后过滤" | ✅ |
| 小瑕疵 | `clientTokenOf(req)` 是本文**首次出现**的辅助函数，§4.1/§2.2 没有登记它（`client-registry` 的公开方法只列了 `register`/`scopeOf`/`revoke`）；另外 §4.4 B 第 502 行新增"收到 `level:'session'` 即 `session/validation-failed`"——这是**行为变化**（`main` 的 `resolveScope` 对未知级别静默回落 `project`），建议在 §9.2 变更记录里点一句 | 不阻塞 |

### 6.4 C 名字读通路（🟢）

| 作者落点 | 内容 | 判定 |
|---|---|---|
| §3.1 第 215 行 | 明写 `main` 串口 `getInfo()` 不返回 `name`，v1 在 **`serial-service.listSessions` 服务侧对两类条目统一合成** `name: registry.nameOf(id) ?? 兜底名` | ✅ 与 `main:host/serial-service.js` 第 192–215 行（只对 SSH 条目透传 `info.name`）一致，且给了正确落点 |
| §3.5 第 264 行 | `${user}@${host} · ${sessionId}` **不再出现**在任何对外字段；一律 `${endpointBase} #${n}`；旧档案 `name` 原样显示、**不回写** | ✅ 与 `main:host/serial-service.js` 第 625 行的事实一致 |
| §8.1 第 909 行 | `serial-session.js` / `ssh-terminal-session.js` **一字不改**，并给出理由（否则 `getInfo()` 反向依赖 registry，L2 依赖 L3） | ✅ **没有被改成"小改"**，与 §2.2 分层表一致 |
| §8.1 第 910 行 | `serial-service.js` 仍为"L3 小改"，三处改动写清；并补了 `app/main.mjs` 的 registry 注入顺序 | ✅ |

### 6.5 D 日志清理（🟢）

§4.4 E 第 559 行写死三条：① 项目级令牌 → 只能是绑定项目，传别的 `projectKey` → `session/scope-required`；② root 且未给 `projectKey`（缺省/空串/纯空白）→ **`uncategorized`**；③ 壳要清别的项目必须显式传、一次一个。并点明 `pruneAllProjects()` 只由定时清理调用、"**没有任何一条路径能让本动作清全部项目**"。
§8.2 第 932 行同口径；§9.3 第 991 行新增**第 4 条用例**（root 不传 `projectKey` → 只清 `uncategorized`）。另 §4.4 E 第 557 行把 `logs.sessions` 的缺省也补成 `uncategorized`（顺带修好了同类隐患）。✅

### 6.6 U9（🟢）

| 行 | 现文 | 判定 |
|---|---|---|
| 69（N21） | 512，UI 规格下次修订对齐 512 | ✅ |
| 72（新增 U9 行） | 512；`1–512` → `≤ 512`（按名称长度，不是字节） | ✅ |
| 184（§3.1 第 3 条） | "已裁定取 512，UI 规格下次修订对齐 512" | ✅ |
| 194（§3.1 字段表 `project`） | **≤ 512**（`trim` 后 `≤ MAX_PROJECT_KEY_LENGTH`，按名称长度不按字节） | ✅ 与 `main` 的 `projectKeyProblem`（`trimmed.length > 512`）一致 |
| 967（§9.1 第 6 项） | 512（已裁定） | ✅ |
| 1025（附录 A U9） | 已裁定：512；需 owner 否 → **否（已裁定）** | ✅ |
| 1027（附录 A 结语） | "U1/U5/U7/U9 已裁定（U9 = 512…）" | ✅ |

`grep '待 owner'` = **0 处**，`待确认` 也 0 处。**协调人裁定要求的行号全部真实存在且已改到**（作者多报的行号没有造成遗漏）。

### 6.7 6 条次级

| 项 | 落点 | 判定 |
|---|---|---|
| E §0.1 作废标注 | 第 15 行标了"恰好 6 条"的初版口径 v3 已作废；第 47 行"取代 v2 的恰好 6 条"；**但第 16 行 B3 行的 `kind` **不改名** 与"MCP 面 `protocol` 升到 2"两句仍未加作废标注**——B3 是唯一没被标注的一行 | 🟡 **半关**（1 行漏标） |
| F `T8′` 删除与 13 行枚举自洽 | `T8′` 已无残留（只在作废说明句里）；合法边表第 395–398 行用 T2/T3/T4/T5/T8/T8b/T9/T10/T11/T11b 十条，逐条对到 from→to；**但 T 表实际是 13 行（T1–T12 + T11b），T8b 不是独立行**，文档第 383/395–398 行定义为"T8 行的另一条边"，自洽 | ✅（表述需注意，见下小瑕疵） |
| G `SCOPE_LEVELS` 口径 | §8.1 第 902 行写死"常量与 `resolveScope` 的 `dshSessionId` 段一字不改，主机侧只收窄在契约层，`session` 成为主机侧没有生产者的死枚举值" | ✅ |
| H `host/launch-failed` 双侧互斥 | §4.7 第 728–731 行三条写死：主机 `/rpc` 永不出 `host/launch-failed`；MCP 结果永不出 `host/start-failed`/`host/start-timeout`；文档凡说"拉主机失败"按面分别写。第 754 行、§9.1 第 966 行同口径 | ✅ |
| I `meta.json` 的 `kind` | §3.7 第 296 行与第 312 行注明是**落盘名**、不是 `sessionType` 也不是芯片分类；读旧档按 `meta.kind`、对外按 `sessionType`、不回写不 dual-write | ✅ |
| J `host.status` 示例 | 第 494 行 `project` 已给 `uncategorized` | ✅ |

**小瑕疵（不阻塞）**：① 6.7-F 的 T 表按作者自报是"13 行"，实际正则数出 **13 行**（T1–T12 共 12 行 + T11b），但 §6.2 要求的"T 表 13 行"与"合法边 10 条"要成立，前提是读者接受 T8b 是 T8 行的一条边而不是独立行——**建议在 T 表脚注加一句"T8 行含两条边，测试时记作 T8/T8b 两个用例"**，否则 `test/session-state.test.mjs` 的用例数会对不上。② 迁移边的算式：第 393 行改成"25 条（5×5，含自环）− 合法跨状态 10 − 自环 5 = 10 条非法"，与 I1–I10 自洽；上一轮写的"20 条"已修正。② 的写法是对的，只是 §9.1 第 7 项若仍写"20 条有向边"会与第 393 行冲突（见 §6.8）。

### 6.8 计数与卫生

| 检查 | 实测 | 结果 |
|---|---|---|
| 动作行去重 | **39 / 39** | ✅ |
| 事件行 | **15**（E1–E15 连续） | ✅ |
| 非法迁移 | **I1–I10 共 10 行** | ✅ |
| T 表 | **13 行**（T1–T12 + T11b） | ✅ 与作者自检一致 |
| 新码表 | `host/*` 9 行（另 3 行是 error-copy 与 MCP 映射表的引用） | ✅ 9 |
| 表格列数 | **55 张表，0 处列数不一致** | ✅ |
| 契约结构 | 39 动作名、15 事件名与 `868d907` **逐字相同**；§4.6 前缀清单 9 行未改；`SERVICE_ERROR_PREFIXES`/`ERROR_CODE_FAMILIES` 的增补仍只有 `host`、`logs` | ✅ 未动结构 |
| 残留旧口径 | `T8′` 只在 v4-F 说明句；"恰好 6 条"只在 §0.1 的作废句（15/47 行）；"`kind` 不改名"仍在第 16 行**未标作废** | 🟡 见 6.7-E |
| 提交与推送 | `git show --stat 7d45f16` 只含文档（+93/−39）；无远端分支包含；工作区只有两份未跟踪报告 | ✅ |

### 6.9 必修清单（2 条小改，都是改字）

1. **A 残留**：§4.6 第 653 行、§4.4 F 第 582 行把"由 `SSH_PROFILE_ERROR_PREFIXES` 收窄成五个细分族"改成"`SSH_PROFILE_ERROR_PREFIXES = ['ssh/']` 是粗放行；五个细分族是 `main` 实际抛出的 `ssh/*` 码的语义分组，不是运行时白名单；判据以 `profileServiceErrorCode()` 的 fallback 为准"。
2. **§0.1 第 16 行（B3）**：给"`kind` 不改名""MCP 面 `protocol` 升到 2"两句补上与第 15 行同款的"v3 已作废 / 由 K1、§4.7 取代"标注。

两条都是同一种改法（把引用改成与 `main`/正文一致的说法），**不动任何动作名、事件名、错误族前缀清单与字段名**。

### 6.10 结论

**🟡 差 2 处改字。** 完成 §6.9 的 A 残留与 §0.1 第 16 行作废标注后，我在同一份报告的 §7 给出冻结结论；**除此之外，5 点（B/C/D/U9 与 4 条次级）、计数（39/15/I1–I10/T 13 行/9 新码/55 表）与结构不变性都已实测通过**，不构成再来一轮全文评审的理由。

---

## 7 冻结确认（提交 `a00db21`，item 48）

- 对象：`deliverables/U-standalone-host-tech-spec.md`（v5，1075 行）；`git show --stat a00db21` 只含这一份文件（37 insertions / 13 deletions）；`git branch -r --contains a00db21` 为空（**未 push、未合并**）。
- 范围：**只核上一轮 §6.9 的 2 处必修（A 因果、§0.1 B3 作废）+ §6.7/§6.5 的 4 处瑕疵（`clientTokenOf`、Δ1、`profile-list-failed`、T 表脚注）与结构不变性**，不重开全文。
- 方式：只读 + `git show 7d45f16:` 逐字比对；未改文档/代码、未提交、未 push、未动 worktree。

### 7.1 结论

**🟢 契约冻结，可进入功能拆分。**

6 处逐条通过，结构不变性实测成立（39 动作名 / 15 事件名 / 9 个 `host/*` 新码 / §4.6 前缀清单 9 行及顺序与 `7d45f16` **完全相同**），计数（39/15/I1–I10/T 表 13 行）与 **57 张表 0 处列数错**一致。

**冻结版本：提交 `a00db21`**（`docs(host): 技术方案 v5，收 v4 复核 2 处必修 + 4 处瑕疵 (item 48)`），文档版本号 v5，行数 1075。

### 7.2 6 处逐条

| # | 项 | 作者落点 | 实测 | 判定 |
|---|---|---|---|---|
| 1 | **A 因果更正** | §4.6 第 668 行、§4.4 F 第 587 与 597 行、§0.1 第 78 行 | 第 587 行写成"`Object.freeze(['ssh/'])` ——**只有一个粗前缀**，`serviceErrorCode()` 的判据是 `prefixes.some(p => code.startsWith(p)) ? code : fallback`，所以凡是 `ssh/*` 的码都**原样透出**（包括不属本族的 `ssh/auth-failed`、`ssh/exec-failed`）；`profileServiceErrorCode()` 只把**不带前缀的底噪**兜成 fallback `'ssh/profile-operation-failed'`"；第 587 行末尾"五个细分族**不是运行时白名单**…是 `main` 实抛码的**快照分组**"；第 597 行"不是 `SSH_PROFILE_ERROR_PREFIXES` 的五个元素（它只有一个 `'ssh/'`）：**粗前缀放行所有 `ssh/*`，分组只用于归类与测试**"；第 668 行同口径并明写"**不是**由五个细分前缀收窄"。表头也改成"细分族（分组，非白名单）"。**全文 `grep '由 SSH_PROFILE_ERROR_PREFIXES 收窄'` = 0** | 🟢 与 `main:host/rpc.js` 第 32 行（`Object.freeze(['ssh/'])`）与 `operation-result.js` 的 `serviceErrorCode` 实现逐字对得上 |
| 2 | **§0.1 第 16 行 B3 作废** | 第 16 行 | "⚠ 本行两条初版口径**已作废**：①「`kind` **不改名**」**v3 已作废**——由 K1 取代…②「**MCP 面** `protocol` 升到 2」**v3 已作废**——由 §4.7 / N2 取代，升的是**主机** `protocol`…MCP 的 `initialize.protocolVersion` 仍是日期串、不变。本行有效部分：…" | 🟢 两句都标了作废并给了取代来源，有效部分另起一句；与第 15 行 B2 的作废写法一致 |
| 3 | **`clientTokenOf` 登记** | §4.1 第 361 行 | `host/host-server.js`（L4）的**纯读取辅助**：`/rpc` 取 `req.headers['x-io-workbench-token']`，`/events`、`/mcp` 取 URL 上的 `?token=`；**只做提取、不校验、不查表、不抛越权错**（缺失返回 `undefined`），校验与解析交给 `client-registry.scopeOf(token)`（缺失/不符 → `host/unauthorized`）；**不是 `client-registry` 的方法、不进它的公开面**（§2.2 仍只有 `register`/`scopeOf`/`revoke`）。§3.1 第 229 行的调用处与之同构 | 🟢 职责边界、三条入口、缺失语义、"不进公开面"四项都写死 |
| 4 | **Δ1 行为差异** | §9.2 第 1002 行、§9.3 第 1014 行 | Δ1 行五列齐全：位置（§4.4 B）、`main` 现状（`resolveScope` 对未知级别静默回落 `project`）、契约行为（`level:'session'` → `session/validation-failed`）、性质（**行为变化（更严）**）、影响面与**理由**（静默降级会被误当成真的 session 级过滤，正是 K3 要消灭的）+ **过渡**（`main` 无任何路径发 `session`，故不升 `protocol`、不需兼容分支，但测试必须覆盖）。第 1004 行另立一句划清"本轮除 Δ1 外都是纯措辞、不触发 §9.2 第 3 条 breaking"。§9.3 作用域断言 **4 条 → 5 条**，第 ⑤ 条即 `scope.level:'session'` → `session/validation-failed` | 🟢 "更严 + 理由 + 过渡"三要素齐，且 Δ1 与"本轮其余无行为变化"分离，不会误判 breaking |
| 5 | **`ssh/profile-list-failed` 唯一来源** | §4.4 F 第 602 行 | "**`ssh/profile-list-failed` 在 `main` 只有一个来源**：`ssh-tool.js` 第 866 行的 fallback `serviceErrorCode(error, 'ssh/profile-list-failed')`，`rpc.js` 的 `ssh/profiles/list` 本身**不产出**它；实现时不要凭空多造来源" | 🟢 与实测一致（`git grep` 仅 `main:host/ssh-tool.js:866` 一处） |
| 6 | **T 表脚注** | §4.2 第 404 行、§9.1 第 983 行、§9.3 第 1013 行 | 三处同口径：**13 行 = T1–T12（12 行）+ T11b**；**T8 一行两条边**（`open→closing` 与 `error→closing`，后者即 T8b，**T8b 没有独立行**）；`session-state.test.mjs` 合法迁移用例**按边算 11 个**（T2/T3/T4/T5/T9/T10/T11/T11b 各 1 + T8/T8b 共 2 + T1 的 `（无）→opening` 1），T6/T7 自环只断言 `presence` 单列。第 404 行的 11 个算式逐项相加 = 11，与 §9.3 第 1013 行枚举逐项相同 | 🟢 三处口径一致，且与 I1–I10 的 10 条互不重叠 |
| 6b | **有向边算式统一** | §0.1 第 47 行、§9.1 第 983 行、§4.2 第 408 行 | 三处全为"**25 条（5×5，含自环）− 合法跨状态 10 − 自环 5 = 10 条**"；上一轮残留的"20 条有向边"已清零 | 🟢 |

### 7.3 结构不变性与计数

| 检查 | 实测 | 结果 |
|---|---|---|
| 39 个动作名（含顺序） | 与 `7d45f16` **逐字相同**（`a00db21` 只改了 `ssh.profiles.list` 一行的**错误列**，动作名与参数列不变） | ✅ |
| 15 个事件名 | 与 `7d45f16` **逐字相同**（E1–E15，`id=name` 序列一致） | ✅ |
| 9 个 `host/*` 新码 | 码表 12 行去重后仍是同一组 9 个，**顺序与内容相同** | ✅ |
| §4.6 前缀清单 | **9 行**（`session/` `port/` `device/` `ssh/` `terminal/` `flash/` `tool/` `host/` `logs/`），**顺序与内容与 `7d45f16` 完全相同**（只改了 `ssh/` 行的说明文字） | ✅ |
| 计数 | 动作 **39/39 去重**；事件 **15**；非法迁移 **I1–I10 共 10 行**；**T 表 13 行** | ✅ |
| 表格列数 | **57 张表，0 处列不一致** | ✅ |
| 字段名 | 未新增/改名（`sessionType`、`kind`、`scope`、`projectKey` 全部原样） | ✅ |
| `grep '待 owner'` | **0 处**（U9 = 512 的结论未被回退） | ✅ |
| 提交与推送 | `git show --stat a00db21` 只含文档（+37/−13）；无远端包含；工作区只有两份未跟踪报告 | ✅ |

diff 口径复核：`a00db21` 共 13 行被删，其中唯一含动作名的删行就是 `ssh.profiles.list` 的那一行（同行重写），**没有任何动作名、事件名、错误码或前缀条目被删除**。

### 7.4 冻结声明

**契约冻结，可进入功能拆分。冻结版本：`a00db21`（文档 v5，1075 行）。**

- 本报告 §2–§7 的全部结论以这个提交为准；此前 §3/§5/§6 列出的问题已全部关闭或降为"实现注意"。
- 冻结后要改，只能走文档 §9.2 的流程（先改本文 + 记变更记录 + 点名影响面 + 只允许加；删/改/重命名一律 breaking，须给过渡版本号与兼容分支）。
- 拆分为功能单元时，`test/host-contract.test.mjs` / `mcp-face.test.mjs` / `host-lock.test.mjs` / `session-state.test.mjs`（13 行、I1–I10、11 个合法边用例）/ `host-scope.test.mjs`（5 条断言 + 1 条装配断言）/ `host-events.test.mjs` 六组测试是冻结项的落地护栏，**先写测试再写实现**是 §9.2 第 5 条写死的顺序。
- 实现期唯一需要持续盯的两处（`main` 事实而非文档缺陷，已在正文写死）：`SSH_PROFILE_ERROR_PREFIXES` 是粗放行（别误当白名单去收窄 `ssh/*`）；`listSessions({scope})` 缺 `scope` 会抛（别在动作层事后过滤）。
