# U-旧RPC死端点清理（item 86）自测记录

- 分支：`cleanup-dead-rpc`（从 main `ae37c2c` 切出）
- 基点：`ae37c2c3b63000b8a5b4b6515ac88018531a4be3`
- 范围：`host/rpc.js`（26 条扁平路由 + 1 条别名 + 两个 handler 导出 + 两个常量）、`host/serial-cli-bridge.js`、12 个引用测试与 175 例用例、相关结构守卫与文档
- 交付：首轮 `cb39837`；评审返工第 1 轮在同一分支追加提交（最终 HEAD sha 见交回报告）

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

> **返工第 1 轮更正（B2）**：上面这条只对「直接 import」成立。`client.js` 的 DSH 非壳分支
> 仍用 22 条旧**方法名**（`serialLog/session/list` 等）经 `rpc.call('/api', method)` 拼出
> `/api/serialLog/*`，属于打包面的生产调用方；评审实测命中。返工已删除该分支并把它纳入
> 结构守卫（见 §9.2），因此本节的「生产调用方：无」现在是准确结论。

`host/serial-cli-bridge.js` 的导入方只有：

```
scripts/serial-cli.mjs:28            stripAnsi
test/serial-cli-bridge.test.mjs:6    createSerialCliBridge, stripAnsi
test/serial-cli-mcp-gaps.test.mjs:8  execOutputText
```

`createSerialCliBridge` 没有生产调用方（item 84 后 CLI 已直连独立主机）。

### 1.2 26 条路由 + 1 条别名

> 下表的「生产调用方」列是返工后的结论；返工前 `client.js` 的 DSH 分支对其中 22 条
> （除 `session/current`、`ssh/terminal/active` 等退役端点外的旧方法名）是打包面调用方，
> 已在 §9.2 删除。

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
  - `ports.list` 仍钉住 catalog 收到的选项：动作面 dispatcher 的 `context()` 没有 `signal`（`ctx.signal` 为 undefined），`peer` 固定 `null`；`assert.deepEqual(observedOptions, { signal: undefined, peer: null })`（N4）。
  - `ssh.open` 用真 `SshConnectService` 验证「归一 + 默认值」仍落到会话创建器：`deepEqual` 整个请求（会拦「多转发一个键」），并显式断言 `maxLines` 不出现；非法参数按层钉死码（参数表 → `session/validation-failed`，SSH 词汇表 → `ssh/validation-failed`），不再二选一（N5）。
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

**`test/log-persist.test.mjs`（34 → 36 例；返工新增 2 例）**
- `RPC logs/read` → `logs.read`（项目令牌 `proj-read`）：分页逐字节相等、`nextOffsetBytes`、越界 `details`、非法参数码、`log-not-found` 全部保留。
- `RPC logs/prune` → `logs.prune`：汇总字段清单、只清本项目、dryRun、参数错、动作面仍含 `logs.prune`/`logs.read` 全部保留。
- `RPC 作用域（P1-6）` → `日志作用域（P1-6）`：令牌绑定项目；伪造 `projectKey` → `session/scope-required`（旧 handler 是 `session/validation-failed` + 两个 details 字段）；root 未指定项目落 `uncategorized`，不碰 `proj-real`。
- 返工新增（N1/N7）：`logs.prune` 与 `logs.sessions` 的归档层领域失败原样带码与 `error.details`，不是 `host/internal`；删掉 `runLogsPrune` 的 catch 会让 N1 用例红（§9.5）。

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
6. `logs.sessions`（返工 N7）：失败时原样带 `error.details`（与 `logs.read` 同口径），不再只留 `cause`。

这 6 条都不改变对外契约，只是让动作面真正返回它自己文档里写的形状；前 5 条是首轮，
第 6 条是返工按评审 N7 补齐。

---

## 四、两个文件的去留结论

- `host/rpc.js`：**删除**。26+1 条路由无生产调用方，行为已由动作面承载；没有保留任何死代码壳。
- `host/serial-cli-bridge.js`：**删除**。`createSerialCliBridge` 无生产调用方（item 84 后 CLI 直连主机）。两个仍被引用的纯函数先搬家：
  - `host/text.js`（新文件，L0）：`stripAnsi` + `execOutputText`（后者依赖 `terminal-text.js` 的 `sanitizeTerminalText`）。
  - `scripts/serial-cli.mjs`、`test/serial-cli-mcp-gaps.test.mjs` 更新 import；`test/serial-cli-bridge.test.mjs` 的 `stripAnsi` 断言搬进 `serial-cli-mcp-gaps`，其余 8 例随旧桥删除。
- `deliverables/evidence/**`：历史取证脚本（43 个文件引用 `host/rpc.js`、若干引用旧桥）**不随本卡更新**，也不由 `npm test` 运行；删除后它们会在 import 阶段失败。保留为历史证据，不再声称可执行——需要复跑时按当时的 commit 检出。

---

## 五、结构守卫与变异红证（返工后为最终版）

### 5.1 守卫

1. `test/architecture.test.mjs` 两条守卫，判据都在 `test/architecture-guards.mjs` 的
   `retiredRpcSurfaceViolations(source, relative, { scanMethods })`：

   - `architecture: the retired flat /api/serialLog RPC surface stays out of production`
     扫 `app/`、`host/`、`shell/`、`mcp/`、`client.js`：
     - 路由字面量改用 `stringLiterals()`（解码 `\u`/`\x`/`\u{}`、相邻拼接、常量模板插值）
       后检查是否含 `/api/serialLog`；
     - import 侧补 `createRequire(...)(...)`（**配平括号**，不再被 `new URL(...)` 的内层
       括号截断）与转义标识符（先 `decodeCodeEscapes` 再匹配，`cre\u0061teRequire` 同样认）；
     - 任意字面量本身就是 `host/rpc.js` / `host/serial-cli-bridge.js` 的路径 → 红
       （兜住「先把说明符放进变量」的写法）。
   - `architecture: the packaged client carries no retired serialLog method dialect`
     扫 `client-src/` 与 `client.js`：26 个旧端点名（`serialLog/session/list`、
     `serialLog/ssh/terminal/*`、`serialLog/logs/*` 等）整串命中即红；错误码
     （`serialLog/stream-error` 等）与流路径（`/serialLog/stream`）不误伤。
2. 扫描面与已知边界（守卫注释里逐字写明）：
   - 不含 `scripts/`：`bench-*` / `u36/capture` 的旧方法名只是本地渲染基准/截图 harness
     的 mock 键，不是进程入口，也不 import `client.js` 或 `host/rpc.js`；纳入会把假宿主
     当成生产调用方。
   - 变量说明符是静态分析边界（`const p='../host/x.js'; import(p)`）：字面量本身仍会被
     上面第三条兜底判红；`const m='session/'+verb` 这类动态方法名判不了，B2 修完后仓库
     里已无这种写法，评审仍可肉眼发现。
3. 变异夹具已进 `test/architecture-guard-mutations.test.mjs`（5 例）：
   路由字面量 6 种写法、`createRequire` 嵌套/转义标识符、直接/动态 import + 转义关键字、
   26 个方法名逐个 + 错误码不误伤、变量拼接的已知边界。
4. 既有守卫只做「文件不存在/放置改变」调整，未削弱：
   - `ENTRY_FILES`：`['host/rpc.js', 'host/session-tool.js', 'host/serial-cli-bridge.js']` → `['host/actions.js', 'host/session-tool.js']`；
   - `FAMILY_ENTRIES`：`['host/rpc.js', 'host/flash-tool.js']` → `['host/actions.js', 'host/flash-tool.js']`；
   - `L0_MODULES` 新增 `host/text.js`；`encoding` 的 gitattributes 样本 `host/rpc.js` → `host/actions.js`。
5. `test/host-retired-endpoints.test.mjs` 原样保留（`session/current`、`ssh/terminal/active` 仍不许回动作表）。

### 5.2 变异 1：绕过守卫的三种写法（返工实测）

| 变异 | 结果 |
|---|---|
| `host/actions.js` 插入 `'/api/serialL\u006fg/session/open'`（评审 M1′） | 红：`host/actions.js: 旧扁平 RPC 路由字面量 "/api/serialLog/session/open"` |
| `app/main.mjs` 插入 `createRequire(new URL('.', import.meta.url))('../host/rpc.js')`（评审 M2） | 红：`app/main.mjs: 引用已删除模块 "../host/rpc.js"` |
| `client-src/lib/host-service-map.js` 写回 `'serialLog/session/list'` | 红：`client-src/lib/host-service-map.js: 旧 RPC 方法方言 "serialLog/session/list"` |

三条恢复后都绿（`retired flat /api/serialLog` pass 1 / fail 0；`packaged client carries no retired` 通过）。

### 5.3 变异 2：把 stripAnsi 的 ANSI 处理改坏

```
host/text.js: stripAnsi(text) { return text; }
```

红（`--test-name-pattern="stripAnsi removes" test/serial-cli-mcp-gaps.test.mjs`）：

```
✖ stripAnsi removes terminal colour codes from CLI output
actual: '\x1B[0;32mI (1029) RX_ALIVE n=1029\x1B[0m'
expected: 'I (1029) RX_ALIVE n=1029'
```

恢复后绿。

### 5.4 变异 3：把日志分页行为改坏

```
host/log-archive.js #readPage: nextOffsetBytes: pageEnd  →  nextOffsetBytes: offsetBytes
```

红（`--test-name-pattern="logs.read：分页拼接" test/log-persist.test.mjs`）：

```
✖ logs.read：分页拼接与文件逐字节相等，越界参数有明确错误和 details
AssertionError: 没有坏行时 nextOffsetBytes 就是偏移+字节数
```

恢复后绿。

### 5.5 变异 4（返工 N1）：删掉 logs.prune 的领域失败包装

```
host/actions.js runLogsPrune: catch (error) { return failure(...) }  →  catch (error) { throw error; }
```

红（新增用例 `logs.prune：归档层的领域失败原样带码与 details`）：

```
✖ logs.prune：归档层的领域失败原样带码与 details
actual: 'host/internal'
expected: 'session/prune-refused'
```

恢复后绿（该用例通过）。三次原始变异 + 返工四条变异后 `git status` 均无未暂存改动。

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
| 返工第 1 轮（最终） | **1713** | **1696** | **7** | **10** |
| delta vs main | **-9** | -8 | **-1** | 0 |

**-9 逐项解释**（`npm test` 的实际计数与 `test(` 声明数同差 +35，动态用例一致）：

| 变化 | 用例数 |
|---|---|
| `test/host-rpc.test.mjs` 删除 7 例（未知端点 1 + Fetch 4 + `session/current` 1 + `ssh/terminal/active` 1） | -7 |
| `test/intermittent-rpc.test.mjs` 删除 Fetch 1 例 | -1 |
| `test/project-isolation.test.mjs` 删除 `session/current` 1 例 | -1 |
| `test/ssh-terminal-rpc.test.mjs` 删除 Fetch 1 例 | -1 |
| `test/serial-cli-bridge.test.mjs` 整文件删除 | -9 |
| `test/serial-cli-mcp-gaps.test.mjs` 接收搬家的 `stripAnsi` 用例 | +1 |
| `test/architecture.test.mjs` 新增旧路由守卫（首轮） | +1 |
| `test/architecture.test.mjs` 新增打包面方法方言守卫（返工 B2） | +1 |
| `test/architecture-guard-mutations.test.mjs` 新增 5 例守卫夹具（B1/B2） | +5 |
| `test/log-persist.test.mjs` 新增 N1/N7 两例 | +2 |
| **合计** | **-9** |

其余文件的用例数不变（改写不增删）。

**红名单（返工后 7 条）**：

1. `ensure-electron` ×4：`dist/version 缺失但包版本对 → …`、`已装 45.7.0 / 固定 44.12.2 → …`、`版本一致 + 二进制在 → …`、`重装后版本仍不对 → …`（环境基线）
2. `host-composition` ×2：
   - `#1 composition: every registered action reaches a real dependency (no *-unavailable)`：
     失败点在 `test/host-composition.test.mjs:221` 的 `projectList.ok`（mcp 令牌 + 无
     `params.projectKey` → `session/scope-required`）。主线更早停在 `ports.list` 的
     `host/internal`；本卡把 `ports.list` 的失败领域化（`port/list-failed`）后，测试前移
     到这条既有断言才暴露。**不是本卡新增红**，是既有期望与新错误码面叠出来的失败点位移。
   - `#2 composition: profiles, guard and log settings are real files, not placeholders`：
     同一条 `spawn udevadm ENOENT` 环境失败；错误码按预期从 `host/internal` 变为
     `port/list-failed`（本卡的领域化修复）。
3. `intermittent-tools` ×1：`serial_session open forwards presence options and permits an intermittent open without portPath`（环境基线）

**与基线的一处差异（必须说明）**：基线里的
`ssh-profile-client` 1 红（`the SSH draft card offers managed/external/legacy modes and selecting a profile fills the connection fields`）
在本轮转绿。原因是该用例的旧期望漏掉了 SSH 草稿卡**一直**会渲染的项目选择器
（`data-dsl-ssh-field="projectKey"`，`client-src/ui/cards.js:201` 无条件渲染）；B2 把
客户端统一到壳路径后，本用例按实际 UI 钉住 `['projectKey', 'authMode', 'profileId']`，
因此不再是红。这不是把产品缺陷改成测试通过：改动前/后 UI 都渲染这个选择器，旧断言是
陈旧期望。其余 7 条与基线同名同因，无新增红。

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

1. **动作面 6 处实现对齐**（见 §3.3；含返工 N7）超出「只删死代码」的字面范围，但没有改契约；如果 owner 认为动作面一行都不许动，前 4 条需要回退，代价是 `logs.sessions` 在生产环境返回 `{}`、`logs.read`/`logs.sessions` 丢 `details`、`logs.prune`/`ports.list` 的领域失败变成 500。
2. `deliverables/evidence/**` 的引用面精确为：39 个文件提到 `host/rpc.js`、0 个文件直接提到
   `serial-cli-bridge`；其中 **30 个 `.mjs`** 会因 import/动态 import 已删模块而不可执行
   （该目录共 88 个 `.mjs`）。全 `deliverables/**` 里提到 `serial-cli-bridge` 的文件是 43 个
   （含评审/自测等文本，不是可执行脚本）。未逐个改写，按历史证据保留。
3. 旧 handler 的几项便利行为没有迁到动作面，且冻结契约不包含它们：`sessionId` 的 trim、`ssh/terminal/open` 转发 `maxLines/connectTimeoutMs/cols/rows`、`session/close` 透传 `device/*`。相关断言已按新契约改写并在 §3.2 注明。
4. 未跑真机（Windows 串口/SSH）、未打安装包、未启动 Electron 壳；本卡验证均为 Node 测试与源码守卫。

---

## 九、返工第 1 轮（评审 `review-dead-rpc` @ `fec7098`）

评审结论：2 阻断（B1 守卫可绕过、B2 打包面仍有旧方法方言调用方）+ 7 非阻断（N1–N7）。
本轮在 `cleanup-dead-rpc` 上追加提交，基点仍 `ae37c2c`。

### 9.1 B1：守卫改成「解码后再判」

- 路由字面量：从 `source.includes('/api/serialLog')` 改为 `stringLiterals()` 的**解码值**判断。
  `o` / `\u{006f}` / `\x6f` / `'/api/' + 'serialLog/...'` / `` `/api/serial${'Log'}/...` ``
  六种写法都有夹具。
- import 侧：`CREATE_REQUIRE_CALL` 的 `[^)]*` 正则被 `createRequire(new URL(...))` 的内层
  括号截断，换成 `parenEnd()` 配平解析；新增 `decodeCodeEscapes()`，`createRequire`
  与 `import` 这类转义标识符先还原再匹配。
- 兜底：任何字面量本身是 `host/rpc.js` / `host/serial-cli-bridge.js` 的路径也红，覆盖
  「先把说明符放进变量再 import」的写法。
- 新夹具 5 例（`test/architecture-guard-mutations.test.mjs`）；实测变异见 §5.2（三种绕过
  写法全部红，恢复后绿）。
- 已知边界：动态拼出的方法名（`'session/' + verb`，verb 是变量）静态判不了；`scripts/`
  不在扫描集（开发基准/截图 harness，不是进程入口），理由写在守卫注释里（N6）。

### 9.2 B2：删掉打包面的 DSH 非壳分支

**删除范围**

1. `client.js`（手写半）：
   - 删除 `shellMode` 判定与 DSH 传输分支（0.2 的 `connection.transport`、0.3 的
     `connectionKernel`），现在**只认** `ctx.connection.kernel`；缺内核当场抛
     `client.js: 独立主机壳必须提供 connection.kernel`。
   - 删除 `modelServices` 的 22 条旧方法名 else 分支，统一 `shellModelServices(transportSeam)`。
   - 删除 DSH 专用槽（`sidebar.right.pane.tab` 会话页、`conversation.session.header.utilities`
     顶栏按钮）与 `HeaderButton`；壳槽（树/设备/新建/草稿/退出/工具/顶栏）改为无条件注册。
   - settings store 固定 `{ scopeLevel: 'global' }`（壳的 root token 只有 global）。
2. `client-src/lib/transport.js`：删除 `DSH_RPC_CHANNEL` 与 `connectionKernel()`（无其它用途）。
3. 传输接缝补 `reconnect: true`：模型重载流需要一条**新**连接（新快照/新基线），而接缝
   默认每会话复用一条；现在显式跳过复用、先拿到新流再关旧流（`serial-log-model.#attachSocket`）。
   这是壳路径下「刷新未恢复」的回归修复，行为与旧 DSH 原样接缝一致。
4. `client.js` 由 `node scripts/build-client.mjs` 重建（`lib/transport`、`model/serial-log-model`、
   `lib/host-service-map` 三个生成区），构建后无未暂存漂移。

**测试影响**

- `test/client-harness.mjs`：测试上下文切到壳路径（`shell: true`、`connection.kernel`），
  记录通道名 `/api` → `shell`；`makeRouter` 的默认用例从旧端点名改为动作名
  （`sessions.list` / `serial.open` / `sessions.close` / `serial.write` / `ssh.open` /
  `ssh.write` / `sessions.activate` / `ports.list`）。
- 20 个 UI/模型测试文件的 router 键与 `calls.endpoint` 断言从 26 个旧方法名映射到冻结动作名；
  仅改名字的地方断言内容不变。
- `test/client-context-03.test.mjs`：删除 DSH 0.2/0.3 两例，保留壳路径回归，并新增
  「缺内核必须抛错」「projectKey 被模型采用」两例（3 例 → 3 例）。
- `test/client-src-isolation.test.mjs`：接缝守卫改为「手写半只许从 `kernel` 建 seam」「生成区
  不得再出现 `connectionKernel` / `DSH_RPC_CHANNEL` / `connection.rpc.call` / `openWebSocket`」。
- `test/port-list.test.mjs`：通道名与接缝错误码按壳路径更新（`transport/rpc-failed`）。
- `test/ssh-profile-client.test.mjs`：按实际 UI 补上 `projectKey` 选择器（见 §6 的红名单说明）。
- 全量重跑：见 §6。

### 9.3 N1 / N7：领域失败与 details 被钉住

- N1：新增 `logs.prune：归档层的领域失败原样带码与 details，不折成 host/internal`；
  变异实测（§5.5）删掉 `runLogsPrune` 的 catch → `host/internal`，用例红；恢复后绿。
- N7：`runLogsSessions` 的 catch 改成与 `logs.read` 同口径，原样带 `error.details`
  （不再只留 `cause`）；新增 `logs.sessions：归档层失败原样带码与 details` 用例。

### 9.4 N4 / N5：断言补回

- N4：`ports.list` 用例恢复对 catalog 入参的断言，如实钉住动作面边界
  `{ signal: undefined, peer: null }`（dispatcher 的 `context()` 没有 `signal`；需要取消能力
  是另一张卡）。
- N5：`ssh.open` 的转发断言从逐字段 `assert.equal` 恢复为**整个请求对象 deepEqual**
  （会拦多转发一个键），并显式断言 `maxLines` 不出现；非法参数按层钉死精确码：
  参数表 → `session/validation-failed`，SSH 词汇表 → `ssh/validation-failed`，不再二选一。

### 9.5 N2 / N3：口径修正

- N2：8 红口径已在 §6 改写：不是「全部环境基线不变」，而是「名单不变，其中
  host-composition #1 的失败点因 `ports.list` 领域化前移、#2 的错误码按预期从
  `host/internal` 变为 `port/list-failed`」；并说明 `ssh-profile-client` 由基线红转绿的原因
  （旧断言漏了 SSH 草稿卡一直渲染的项目选择器）。
- N3：证据引用面改为精确数字（§8 第 2 条）：evidence 里 39 个文件提到 `host/rpc.js`、
  30 个 `.mjs` 不可执行；全 `deliverables/**` 43 个文件提到 `serial-cli-bridge`（含文本）。

### 9.6 N6：守卫边界写清

守卫注释与 §5.1 已声明：扫描面 = `app/` `host/` `shell/` `mcp/` `client-src/` `client.js`；
`scripts/` 排除（开发基准/截图 harness 的 mock 不是进程入口）；变量说明符与动态方法名是
静态分析边界；打包面（`client-src/` + `client.js`）额外扫方法方言。

### 9.7 返工后的遗留

1. `scripts/bench-*`、`scripts/u36/capture/scenarios.mjs` 仍用旧方法名做渲染基准/截图 mock。
   它们是开发工具，不 import `client.js`/`host/rpc.js`，不在守卫扫描集；若 owner 希望连开发
   脚本也统一到动作名，可另开卡（会改变基准 harness 的输入数据）。
2. `deliverables/evidence/**` 的 30 个 `.mjs` 仍不可执行（历史证据），未逐个改写。
3. `ssh-profile-client` 由基线红转绿（§6）；若协调者要求严格维持 8 红名单，需要把该用例
   的期望退回旧值并接受它与实际 UI 不符——本轮判断「按实际 UI 钉住」更正确，特此报备。
4. 未跑真机（Windows 串口/SSH）、未启动 Electron 壳、未打安装包；`client.js` 的 DSH 分支
   判断来自源码与测试，不是运行期抓包。
