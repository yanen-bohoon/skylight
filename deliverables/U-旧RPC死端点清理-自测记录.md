# U-旧RPC死端点清理（item 86）自测记录

- 分支：`cleanup-dead-rpc`（从 main `ae37c2c` 切出）
- 基点：`ae37c2c3b63000b8a5b4b6515ac88018531a4be3`
- 范围：`host/rpc.js`（26 条扁平路由 + 1 条别名 + 两个 handler 导出 + 两个常量）、`host/serial-cli-bridge.js`、12 个引用测试与 175 例用例、相关结构守卫与文档
- 交付：代码与本文档同一提交（commit sha 见交回报告）

---

## 一、盘点与证死

### 1.1 证据口径

在 main `ae37c2c` 上执行（`GIT_DIR`/`GIT_WORK_TREE` 指向本 worktree）：

```
git grep -n "from './rpc.js'\|from '../host/rpc.js'" HEAD -- app host shell mcp client.js client-src
# → 0 行（生产入口没有任何 import）

git grep -n "SERIAL_LOG_ROUTES" HEAD -- ':!host/rpc.js' ':!test' ':!deliverables'
# → 只有 docs/ARCHITECTURE.md:155 的扩展点说明（本轮已改）

git grep -n "host/rpc.js" HEAD -- ':!deliverables' ':!test'
# → 只有 CONTEXT/ARCHITECTURE 的说明文字与 host/actions.js:579、host/operation-result.js:5 的注释
```

`host/rpc.js` 的导入方只有 12 个测试文件与 `deliverables/evidence/**` 的历史取证脚本；
`app/main.mjs`、`host/host-server.js`、`shell/`、`mcp/`、`client.js` 都不 import 它。
26 条路由的路径字符串 `/api/serialLog/*` 在生产目录里出现 0 次（只在 `host/rpc.js` 与测试里）。

`host/serial-cli-bridge.js` 的导入方只有：

```
scripts/serial-cli.mjs:28            stripAnsi
test/serial-cli-bridge.test.mjs:6    createSerialCliBridge, stripAnsi
test/serial-cli-mcp-gaps.test.mjs:8  execOutputText
```

`createSerialCliBridge` 没有生产调用方（item 84 后 CLI 已直连独立主机）。

### 1.2 26 条路由 + 1 条别名

「行为归宿」列就是冻结动作面里承载同一行为的动作名。26 条全部有一一对应或明确退役结论；
**没有任何一条仍有生产调用方**。

| # | 旧路由 `path` / `method` | 生产调用方 | 引用它的测试 | 行为归宿 |
|---|---|---|---|---|
| 1 | `/api/serialLog/ports/list` / `serialLog/ports/list` | 无 | host-rpc（2 例）、host-rpc inUse（1 例） | `ports.list` |
| 2 | `/api/serialLog/session/open` / `serialLog/session/open` | 无 | host-rpc（6 例）、intermittent-rpc（3 例）、serial-open-vocabulary（2 例）、close-timeout-copy（1 例）、session-rpc-scope（2 例 E2E） | `serial.open` |
| 3 | `/api/serialLog/session/close` / `serialLog/session/close` | 无 | host-rpc（2 例）、close-timeout-copy（1 例）、close-timeout-end-to-end（2 例）、intermittent-rpc（1 例）、project-isolation（2 例）、session-rpc-scope（2 例） | `sessions.close` |
| 4 | `/api/serialLog/session/current` / `serialLog/session/current` | 无 | host-rpc（1 例）、project-isolation（1 例） | **已退役**：`sessions.list` 的 `active` 字段（`test/host-retired-endpoints.test.mjs` 守卫） |
| 5 | `/api/serialLog/session/list` / `serialLog/session/list` | 无 | host-rpc（3 例）、close-timeout-end-to-end（2 例）、intermittent-rpc（1 例）、project-isolation（1 例）、session-rpc-scope（E2E 轮询） | `sessions.list` |
| 6 | `/api/serialLog/session/write` / `serialLog/session/write` | 无 | host-rpc（3 例）、write-data（3 例）、intermittent-rpc（1 例）、project-isolation（1 例）、session-rpc-scope（E2E） | `serial.write` |
| 7 | `/api/serialLog/ssh/terminal/open` / `serialLog/ssh/terminal/open` | 无 | host-rpc（3 例）、ssh-terminal-rpc（2 例）、session-rpc-scope（模型注入） | `ssh.open` |
| 8 | `/api/serialLog/ssh/terminal/input` / `serialLog/ssh/terminal/input` | 无 | ssh-terminal-rpc（2 例）、operation-result（1 例）、write-data（3 例）、project-isolation（1 例）、session-rpc-scope（模型注入） | `ssh.write` |
| 9 | `/api/serialLog/ssh/terminal/resize` / `serialLog/ssh/terminal/resize` | 无 | ssh-terminal-rpc（2 例）、project-isolation（1 例）、session-rpc-scope（模型注入） | `ssh.resize` |
| 10 | `/api/serialLog/ssh/terminal/active` / `serialLog/ssh/terminal/active` | 无 | host-rpc（1 例） | **已退役**：`sessions.activate`（`test/host-retired-endpoints.test.mjs` 守卫） |
| 11 | `/api/serialLog/ssh/terminal/archive` / `serialLog/ssh/terminal/archive` | 无 | session-rpc-scope（4 例 E2E） | `ssh.archive.get` |
| 12 | `/api/serialLog/ssh/terminal/archive-now` / `serialLog/ssh/terminal/archive-now` | 无 | session-rpc-scope（模型注入，未单独调用） | `ssh.archive.now` |
| 13 | `/api/serialLog/ssh/guard/get` / `serialLog/ssh/guard/get` | 无 | 无直接用例 | `ssh.guard.get` |
| 14 | `/api/serialLog/ssh/guard/set` / `serialLog/ssh/guard/set` | 无 | 无直接用例 | `ssh.guard.set` |
| 15 | `/api/serialLog/ssh/profiles/list` / `serialLog/ssh/profiles/list` | 无 | 无直接用例 | `ssh.profiles.list` |
| 16 | `/api/serialLog/ssh/profiles/create` / `serialLog/ssh/profiles/create` | 无 | 无直接用例 | `ssh.profiles.create` |
| 17 | `/api/serialLog/ssh/profiles/update` / `serialLog/ssh/profiles/update` | 无 | 无直接用例 | `ssh.profiles.update` |
| 18 | `/api/serialLog/ssh/profiles/delete` / `serialLog/ssh/profiles/delete` | 无 | 无直接用例 | `ssh.profiles.delete` |
| 19 | `/api/serialLog/ssh/profiles/repair` / `serialLog/ssh/profiles/repair` | 无 | 无直接用例 | `ssh.profiles.repair` |
| 20 | `/api/serialLog/ssh/profiles/rotate` / `serialLog/ssh/profiles/rotate` | 无 | 无直接用例 | `ssh.profiles.rotate` |
| 21 | `/api/serialLog/ssh/profiles/audit` / `serialLog/ssh/profiles/audit` | 无 | 无直接用例 | `ssh.profiles.audit` |
| 22 | `/api/serialLog/ssh/host-key/changes` / `serialLog/ssh/host-key/changes` | 无 | 无直接用例 | `ssh.hostkey.changes` |
| 23 | `/api/serialLog/logs/prune` / `serialLog/logs/prune` | 无 | log-viewer（6 例）、log-persist（2 例） | `logs.prune` |
| 24 | `/api/serialLog/logs/read` / `serialLog/logs/read` | 无 | log-viewer（分页读取链路）、log-persist（2 例） | `logs.read` |
| 25 | `/api/serialLog/logs/sessions` / `serialLog/logs/sessions` | 无 | log-viewer（removed 链路、接线） | `logs.sessions` |
| 26 | `/api/serialLog/logs/settings` / `serialLog/logs/settings` | 无 | log-viewer（settings 1 例） | `logs.settings` |
| 别名 | `/api/ports.list` / `ports.list`（`SERIAL_LOG_ALIAS_ROUTES`） | 无 | 无直接用例 | `ports.list` |

### 1.3 handler 与常量

| 符号 | 位置（删除前） | 生产调用方 | 被谁用 | 结论 |
|---|---|---|---|---|
| `createSerialLogRpcHandler` | `host/rpc.js:623` | 无 | 12 个测试文件 | 删除；行为拆到冻结动作面 |
| `createSerialLogFetchHandler` | `host/rpc.js:1268` | 无（DSH Fetch 挂载点已随插件层删除） | host-rpc、intermittent-rpc、ssh-terminal-rpc 共 4 例 | 删除；4 例随路由形状一起删 |
| `SERIAL_LOG_ROUTES` | `host/rpc.js:42` | 无 | host-rpc 整表断言、log-persist 路由断言 | 删除；整表断言随之删除（旧表已无对应实现） |
| `SERIAL_LOG_ALIAS_ROUTES` | `host/rpc.js:183` | 无 | 无 | 删除 |
| `SERIAL_LOG_ROUTE_PATH` / `SERIAL_LOG_METHOD` | `host/rpc.js:35-36` | 无 | 无（仅被 fetch handler 默认值引用） | 删除 |

结论：26 条路由 + 1 条别名、两个 handler、两个常量**全部证死**，无一条需要保留。

---

## 二、删除清单

| 文件 | 行数 | 内容 |
|---|---|---|
| `host/rpc.js` | -1313 | 26 条路由表、别名、两个 handler、专用校验/日志代码 |
| `host/serial-cli-bridge.js` | -816 | 旧 CLI 本地 JSON-RPC 桥整体退役 |
| `test/serial-cli-bridge.test.mjs` | -320 / 9 例 | 只测旧桥（`createSerialCliBridge` 8 例 + `stripAnsi` 1 例）；`stripAnsi` 断言搬到 `test/serial-cli-mcp-gaps.test.mjs` |

测试用例删除（共 10 例，均为「只测旧路由形状/已退役行为」）：

| 文件 | 用例 | 为什么不再需要 |
|---|---|---|
| `test/host-rpc.test.mjs` | `unknown endpoints return serialLog/unknown-endpoint without touching the catalog` | 未知端点的旧码随 handler 删除；未知动作的 `host/internal` 由 `host-contract` 覆盖 |
| `test/host-rpc.test.mjs` | `session/write Fetch route dispatches the short session/write endpoint` | DSH Fetch 路由已不存在 |
| `test/host-rpc.test.mjs` | `session/open Fetch route dispatches the short session/open endpoint` | 同上 |
| `test/host-rpc.test.mjs` | `the Fetch route accepts a client-request envelope and returns a server-response envelope` | 同上 |
| `test/host-rpc.test.mjs` | `the Fetch route rejects malformed and mismatched client-request envelopes with 400` | 同上 |
| `test/host-rpc.test.mjs` | `session/current returns the active session info or null` | 端点已退役（`sessions.list.active` 取代，`host-retired-endpoints` 守卫） |
| `test/host-rpc.test.mjs` | `ssh/terminal/active remembers the panel tab and rejects unknown sessions` | 端点已退役（`sessions.activate` 取代，同上守卫） |
| `test/intermittent-rpc.test.mjs` | `session/open Fetch route accepts intermittent options end to end` | DSH Fetch 路由已不存在；参数转发由同文件 `serial.open` 用例覆盖 |
| `test/project-isolation.test.mjs` | `session/current is filtered and never falls back to another project` | 端点已退役；`sessions.list` 的项目隔离由同文件其他用例覆盖 |
| `test/ssh-terminal-rpc.test.mjs` | `ssh/terminal/open Fetch route dispatches the short endpoint` | DSH Fetch 路由已不存在；`ssh.open` 由同文件 PTY E2E 覆盖 |

---

## 三、迁移改写清单

统一做法：新增 `test/action-harness.mjs`（真 `createActionDispatcher` + 真 `ClientRegistry`），
把 `handler('session/open', payload)` 之类改为 `call('serial.open', payload)`；作用域从
「payload 里的 `dshSessionId`/`projectKey` 派生」改为「令牌绑定」（K3）。凡断言强度不变的
用例只换入口；形状确实随冻结契约变化的，逐条列在下面。

### 3.1 入口映射

| 旧端点 | 新动作 | 返回形状差异 |
|---|---|---|
| `ports/list` | `ports.list` | 每条端口固定补 `inUse`（无会话服务时 false） |
| `session/open` | `serial.open` | `scope` 由令牌给；`channel` 仍为 `panel` |
| `session/close` | `sessions.close` | 成功值多一个 `sessionId`；失败码收窄到 `session/` 族 |
| `session/list` | `sessions.list` | root 令牌报 `projectKey: null`（全局视角）；项目令牌报绑定键 |
| `session/write` | `serial.write` | 成功值多一个 `sessionId` |
| `ssh/terminal/open` | `ssh.open` | 只转发 8 个冻结键；默认值由 `ssh-connect` 补 |
| `ssh/terminal/input` | `ssh.write` | 参数错统一 `session/validation-failed` |
| `ssh/terminal/resize` | `ssh.resize` | 参数错统一 `session/validation-failed` |
| `ssh/terminal/archive[-now]` | `ssh.archive.get` / `ssh.archive.now` | 同形 |
| `logs/prune` / `logs/read` / `logs/sessions` / `logs/settings` | 同名动作 | 同形；作用域由令牌给 |

### 3.2 逐文件

**`test/write-data.test.mjs`（5 例，断言全部保留）**
- 入口：`createSerialLogRpcHandler` 的 `session/write` / `ssh/terminal/input` → `serial.write` / `ssh.write`。
- 断言：四个入口（动作面两个 + `serial_session` 工具 + CLI）解出的字节与拒绝结论逐字不变。
- 服务桩补 `listSessions`（`serial.write` 要先确认会话种类）与 `getSshTerminalSession`（`ssh.write` 的前置查找）。

**`test/serial-open-vocabulary.test.mjs`（5 例，断言保留 + 一处归一化）**
- `driveRpc` → `driveHost`（`serial.open`）。
- 四入口拒绝文案仍是同一句；动作面在词汇表结论前加参数名前缀（`path：…`），比较前只剥这一层前缀，核心句逐字相同。

**`test/close-timeout-copy.test.mjs`（7 例）**
- 原 `RPC：关闭超时与打不开端口在结果和日志里是两件事` → `动作面：…`；`session/close`→`sessions.close`、`session/open`→`serial.open`。
- code / 中文文案 / `details.cause` 断言不变。
- 删掉旧 handler 自己的两行 `[serial-log] …` 诊断日志断言：动作面没有 logger 出口，这两行日志行为已不存在（UI/CLI 消费的是结果信封，不是日志）。

**`test/close-timeout-end-to-end.test.mjs`（2 例，断言全部保留）**
- 客户端 router 改为 `sessions.list` / `sessions.close`，使用绑定 `uncategorized` 的项目令牌（旧 handler 的默认项目），`session/list` 才会报回模型需要的 projectKey。
- 面板渲染、重试按钮、真发起关闭的断言一字未改。

**`test/host-rpc.test.mjs`（31 → 24 例）**
- 保留并改写 24 例：端口列表 3 例、`serial.open` 6 例、`sessions.close` 2 例、`sessions.list` 3 例、`serial.write` 3 例、`ports.list` inUse 1 例、`ssh.open` 3 例、动作面并发/状态机 4 例（原样）。
- 断言变化：
  - `serial.open` 的 `scope` 由 `{level:'project', projectKey:'uncategorized', dshSessionId:null}` 变为 root 令牌的 `{level:'global'}`（项目令牌用例仍是绑定项目）。
  - `sessions.close` 成功值多 `sessionId`；`sessions.list` root 的 `projectKey` 由 `'uncategorized'` 变为 `null`。
  - `serial.write` 成功值多 `sessionId`；`sessionId: ' s1 '` 的 trim 断言删除（动作面按原串查；面板/CLI 发的都是规范 id）。
  - `ssh.open` 用真 `SshConnectService` 验证「归一 + 默认值」仍落到会话创建器（host/user trim、port、`connectTimeoutMs:10000`、`cols:120`、`rows:30`、identityFile/password）；非法参数用「参数表或装配层」的 validation 码之一断言，且会话创建器一次都没被调到。
  - `sessions.list` 服务抛错按冻结契约改为 `host/internal`（`host-contract` 的 500 契约），旧 `session/list-failed` 兜底随旧 handler 删除。
- 删除 7 例见上表。

**`test/intermittent-rpc.test.mjs`（7 → 6 例）**
- `session/open` → `serial.open`（3 例）、`session/write` → `serial.write`（1 例）、`session/list` → `sessions.list`（1 例）、device 码透传（1 例）全部保留。
- `scope` 期望改为 `{level:'global'}`；`sessions.list` 用项目令牌拿回 `projectKey: 'uncategorized'`。
- `sessions.close` 的 device/\* 透传按 §4.4 B 收窄为 `session/close-failed`（动作面契约）；`serial.write` 的 device/\* 透传仍钉住。

**`test/log-viewer.test.mjs`（24 例全部保留）**
- 7 处 handler 构造改为 `logHandlerFor(archive, projectKey)`：`logs/settings|prune|read|sessions` 走动作面，项目令牌绑定原来 `resolveCallerScope` 返回的键。
- `prune 失败（无会话上下文）` → `prune 作用域冲突如实进快照`：旧「没有 dshSessionId 就拒」判据随 handler 删除；新路径用「项目令牌 + 自称别的项目」触发同一 `session/scope-required`，快照仍如实显示失败。
- `logs/prune removed` 链路断言（汇总、逐目录原因、台账）逐字保留。

**`test/log-persist.test.mjs`（34 例全部保留）**
- `RPC logs/read` → `logs.read`（项目令牌 `proj-read`）：分页逐字节相等、`nextOffsetBytes`、越界 `details`、非法参数码、`log-not-found` 全部保留。
- `RPC logs/prune` → `logs.prune`：汇总字段清单、只清本项目、dryRun、参数错、动作面仍含 `logs.prune`/`logs.read` 全部保留。
- `RPC 作用域（P1-6）` → `日志作用域（P1-6）`：令牌绑定项目；伪造 `projectKey` → `session/scope-required`（旧 handler 是 `session/validation-failed` + 两个 details 字段）；root 未指定项目落 `uncategorized`，不碰 `proj-real`。

**`test/project-isolation.test.mjs`（24 → 23 例）**
- 4 例改写：终端输入/缩放越权、`sessions.list` 不放大、串口写/关越权、关 SSH 终端越权；全部改为项目令牌，断言码不变（`session/not-found`）。
- `sessions.list` 的「自称别的项目」由旧「42 当 projectKey → ssh/validation-failed」改为「令牌 A 自称项目 B → `session/scope-required`」；形状错用 `scope.level='session'` → `session/validation-failed`。
- 删除 1 例 `session/current`（端点退役）。

**`test/session-rpc-scope.test.mjs`（7 例全部保留）**
- `createHost` 改为「按 DSH Session 换项目令牌」+ 模型方言到动作名的翻译表（`session/*`→`sessions.*`、`ssh/terminal/input`→`ssh.write` 等）。
- 未分类归档请求按模型自己的规则换 `uncategorized` 令牌；其他请求按 `dshSessionId` 换项目令牌。
- 「B 自称项目 A」的归档读取由 `ssh/archive-not-found` 改为授权点的 `session/scope-required`（令牌绑定不可覆盖），安全性质更强。
- 关闭/写入/轮询/归档可见性断言全部保留。

**`test/operation-result.test.mjs`（20 例全部保留）**
- `SSH_TERMINAL_CODE_FAMILIES` 的路由用例改用 `ssh.write` + 会话桩；`session/*`、`ssh/*` 原样透传不变。

**`test/ssh-terminal-rpc.test.mjs`（8 → 7 例）**
- 前 3 例改 `ssh.write` / `ssh.resize`：参数错码统一为 `session/validation-failed`；未知会话仍是 `session/not-found`（由动作面的会话查找给出，不再依赖服务抛错）。
- 假 PTY E2E 改 `ssh.open`/`ssh.write`/`ssh.resize`/`sessions.close`；`ssh.open` 不再转发 `cols/rows`（§4.4 D 只 8 键），会话默认仍是 120×30，断言值不变；关闭成功值多 `sessionId`。
- 删除 Fetch 路由 1 例。

### 3.3 动作面实现对齐（无契约变化，必须记录）

清理过程中发现动作面有 4 处实现与其冻结契约（§4.4 / §4.1）不一致，导致「行为覆盖」会真的丢失。
只修实现、不改任何动作名/参数名/成功形状/错误码族：

1. `logs.sessions`：`archive.listSessions()` 是异步，原实现没有 `await`，`value.sessions` 会是 Promise（HTTP 序列化成 `{}`）。补 `await`。
2. `logs.read`：失败时用 `serviceFailure` 只保留 `details.cause`，丢掉了归档层的 `{offsetBytes,sizeBytes}`（评审 P2-3）。改为原样带 `error.details`。
3. `logs.prune`：归档层抛错时没有 catch，会被分派器折成 `host/internal`；补成领域失败（`session/prune-failed` 兜底 + `details`）。
4. `ports.list`：`catalog.list` 抛错时同样落到 `host/internal`；补成 `port/list-failed`。
5. `sessions.list` 的**抛错**语义保持冻结契约的 `host/internal`（500），没有改成领域失败；旧 RPC 的 `session/list-failed` 兜底不恢复。

这 5 条都不改变对外契约，只是让动作面真正返回它自己文档里写的形状。

---

## 四、两个文件的去留结论

- `host/rpc.js`：**删除**。26+1 条路由无生产调用方，行为已由动作面承载；没有保留任何死代码壳。
- `host/serial-cli-bridge.js`：**删除**。`createSerialCliBridge` 无生产调用方（item 84 后 CLI 直连主机）。两个仍被引用的纯函数先搬家：
  - `host/text.js`（新文件，L0）：`stripAnsi` + `execOutputText`（后者依赖 `terminal-text.js` 的 `sanitizeTerminalText`）。
  - `scripts/serial-cli.mjs`、`test/serial-cli-mcp-gaps.test.mjs` 更新 import；`test/serial-cli-bridge.test.mjs` 的 `stripAnsi` 断言搬进 `serial-cli-mcp-gaps`，其余 8 例随旧桥删除。
- `deliverables/evidence/**`：历史取证脚本（43 个文件引用 `host/rpc.js`、若干引用旧桥）**不随本卡更新**，也不由 `npm test` 运行；删除后它们会在 import 阶段失败。保留为历史证据，不再声称可执行——需要复跑时按当时的 commit 检出。

---

## 五、结构守卫与变异红证

### 5.1 守卫

1. 新增 `test/architecture.test.mjs`：
   `architecture: the retired flat /api/serialLog RPC surface stays out of production`
   - 扫 `app/`、`host/`、`shell/`、`mcp/`、`client.js`；
   - 源码（剥注释）出现 `/api/serialLog` 即红；
   - import 目标解析为 `host/rpc.js` 或 `host/serial-cli-bridge.js` 即红（说明符走 `importSpecifiers` 的解码路径）。
2. 既有守卫只做「文件不存在/放置改变」调整，未削弱：
   - `ENTRY_FILES`：`['host/rpc.js', 'host/session-tool.js', 'host/serial-cli-bridge.js']` → `['host/actions.js', 'host/session-tool.js']`（两个被删入口换成现在真正能打开串口的动作面）。
   - `FAMILY_ENTRIES`：`['host/rpc.js', 'host/flash-tool.js']` → `['host/actions.js', 'host/flash-tool.js']`。
   - `L0_MODULES` 新增 `host/text.js`（纯函数，只 import L0 的 `terminal-text.js`），L0 纯度守卫覆盖它。
   - `test/encoding.test.mjs` 的 gitattributes 样本 `host/rpc.js` → `host/actions.js`（文件不存在，等同替换）。
3. `test/host-retired-endpoints.test.mjs` 原样保留（`session/current`、`ssh/terminal/active` 仍然不许回动作表）。

### 5.2 变异 1：把旧路由 import 回生产入口

```
app/main.mjs 顶部插入：
import { SERIAL_LOG_ROUTES } from '../host/rpc.js';
```

红（`node --test --test-isolation=none --test-name-pattern="retired flat /api/serialLog" test/architecture.test.mjs`）：

```
✖ architecture: the retired flat /api/serialLog RPC surface stays out of production
AssertionError [ERR_ASSERTION]: 旧扁平 RPC（host/rpc.js）/ 旧 CLI 桥是死端点：生产入口不许再 import 或重挂路由
+   'app/main.mjs -> host/rpc.js'
```

恢复后绿：`✔ … (1261ms) / pass 1 / fail 0`。

### 5.3 变异 2：把 stripAnsi 的 ANSI 处理改坏

```
host/text.js: stripAnsi(text) { return text; }   // 原为 replace(/\u001b\[[0-?]*[ -/]*[@-~]/g,'')
```

红（`--test-name-pattern="stripAnsi removes" test/serial-cli-mcp-gaps.test.mjs`）：

```
✖ stripAnsi removes terminal colour codes from CLI output
actual: '\x1B[0;32mI (1029) RX_ALIVE n=1029\x1B[0m'
expected: 'I (1029) RX_ALIVE n=1029'
```

恢复后绿（同一用例通过）。

### 5.4 变异 3：把日志分页行为改坏

```
host/log-archive.js #readPage: nextOffsetBytes: pageEnd  →  nextOffsetBytes: offsetBytes
```

红（`--test-name-pattern="logs.read：分页拼接" test/log-persist.test.mjs`，即改写后的动作面用例）：

```
✖ logs.read：分页拼接与文件逐字节相等，越界参数有明确错误和 details
AssertionError: 没有坏行时 nextOffsetBytes 就是偏移+字节数
```

恢复后绿（34/34 通过）。

三次变异后 `git status` 无未暂存改动；红/绿均在本 worktree 实测。

---

## 六、全量测试与基线对账

命令（WSL worktree 必须带 git 环境）：

```
export GIT_DIR=<主仓>/.git/worktrees/whitefish GIT_WORK_TREE=<worktree>
npm test   # node --test --test-isolation=none "test/*.test.mjs"
```

| | tests | pass | fail | skipped |
|---|---|---|---|---|
| main `ae37c2c` 基线 | 1722 | 1704 | 8 | 10 |
| 清理后 | **1705** | **1687** | **8** | **10** |
| delta | **-17** | -17 | 0 | 0 |

**-17 逐项解释**：

| 变化 | 用例数 |
|---|---|
| `test/host-rpc.test.mjs` 删除 7 例（未知端点 1 + Fetch 4 + `session/current` 1 + `ssh/terminal/active` 1） | -7 |
| `test/intermittent-rpc.test.mjs` 删除 Fetch 1 例 | -1 |
| `test/project-isolation.test.mjs` 删除 `session/current` 1 例 | -1 |
| `test/ssh-terminal-rpc.test.mjs` 删除 Fetch 1 例 | -1 |
| `test/serial-cli-bridge.test.mjs` 整文件删除 | -9 |
| `test/serial-cli-mcp-gaps.test.mjs` 接收搬家的 `stripAnsi` 用例 | +1 |
| `test/architecture.test.mjs` 新增旧路由结构守卫 | +1 |
| **合计** | **-17** |

其余 11 个受影响文件的用例数不变（改写不增删）。

**8 红名单**（与基线逐条同名，无新增红）：

1. `ensure-electron` ×4：`dist/version 缺失但包版本对 → …`、`已装 45.7.0 / 固定 44.12.2 → …`、`版本一致 + 二进制在 → …`、`重装后版本仍不对 → …`
2. `host-composition` ×2：`composition: every registered action reaches a real dependency (no *-unavailable)`、`composition: profiles, guard and log settings are real files, not placeholders`
3. `intermittent-tools` ×1：`serial_session open forwards presence options and permits an intermittent open without portPath`
4. `ssh-profile-client` ×1：`the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields`

已知 flake `client.test.mjs:727`、`shell-mount.test.mjs:124` 本轮未红。

---

## 七、文档与证据

- `README.md`：
  - CLI 章节改为「独立主机 `POST /rpc` 动作面」，`host open` 拉 `app/main.mjs`（`--shell=auto`），`--app desktop` 只作旧脚本兼容；
  - 退出码 3 的示例 JSON 与实际文案对齐；
  - 日志查看器的 `serialLog/logs/*` 方言改为 `logs.*` 动作名；权限边界改为「作用域只由令牌给」。
- `CONTEXT.md`：串口操作代理改为走独立主机动作面；操作结果的共用面改为动作面/工具/CLI。
- `docs/ARCHITECTURE.md`：L4 移除 `rpc`/`serial-cli-bridge`，L0 增加 `text`；`index.js` 相关表述改为已删除；「新增一个 RPC 路由」改为「新增一个动作」。
- `docs/DETAIL.md`：`serialLog/ssh/terminal/open` → `ssh.open`。
- 历史验证记录（`docs/VERIFICATION-*.md`、`docs/HARDWARE-ACCEPTANCE.md`）与 `deliverables/**` 不动：它们是当时的记录，不是现行口径。

---

## 八、未验证项与遗留

1. **动作面 5 处实现对齐**（见 §3.3）超出「只删死代码」的字面范围，但没有改契约；如果 owner 认为动作面一行都不许动，第 1/2/3/4 条需要回退，代价是 `logs.sessions` 在生产环境返回 `{}`、`logs.read` 丢 `details`、`logs.prune`/`ports.list` 的领域失败变成 500。
2. `deliverables/evidence/**` 的 43 个脚本不再可执行（import 已删模块）；未逐个改写，按历史证据保留。
3. 旧 handler 的几项便利行为没有迁到动作面，且冻结契约不包含它们：`sessionId` 的 trim、`ssh/terminal/open` 转发 `maxLines/connectTimeoutMs/cols/rows`、`session/close` 透传 `device/*`。相关断言已按新契约改写并在 §3.2 注明。
4. 未跑真机（Windows 串口/SSH）、未打安装包、未启动 Electron 壳；本卡验证均为 Node 测试与源码守卫。
