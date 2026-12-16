# 自测记录 · U-serial-scope-funnel 串口会话查找按项目收口（item 31）

- 分支 / worktree：`serial-scope-funnel`（`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\serial-scope-funnel`）
- 首次提交：`8ed5f9f`（32 文件 +911/−371）
- **复评返工提交：`bf212a3`（24 文件 +342/−112，未 amend `8ed5f9f`）**
- 基线：`0331efc`，`npm test` 935 例全绿（`deliverables/evidence/baseline-test.log`）
- 结果：`npm test` **952 例 952 绿 0 红**，100.9s（`deliverables/evidence/rework-green-final.log`）
- 新增用例合计 **17 条**（10 → 12 在 `project-isolation`，2 在 `session-registry-unit`，2 在 `architecture`，1 在 `serial-cli-bridge`）；952 − 935 = 17，对得上。
- 未 push、未开 PR。

> 本版按复评报告 `deliverables/U-serial-scope-funnel-评审报告.md` 修完 B1/B2/B3 与 N1/N2/N3/N5；N4/N6/N7 按指示留给下一张卡，未动。

## 一、验收标准逐条自测

| # | 验收标准（实施要求 / 冻结决定 / 复评项） | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | `findSerialSession({ sessionId, stableId, scope })` 是找串口会话的唯一入口；删除 `getActiveSession`，九个调用点迁移；只返回串口会话 | `project scope: findSerialSession never returns an SSH terminal`；结构守卫断言 `getActiveSession` 为 0、`#registry.active(SESSION_KINDS.SERIAL` 全文件只有 1 处、任何 `Active+Serial` 混名或 `byKind(SERIAL).at(-1)` 都算第二入口；`grep` 复核 9 个调用点 | 通过 | `test/project-isolation.test.mjs:377`、`test/architecture.test.mjs:324` |
| 2 | 会话查找族缺 scope 抛 `TypeError`，不静默落默认项目；Host 内部看全部显式写 `GLOBAL_SCOPE` | `SessionRegistry: a lookup without a scope is a TypeError`（七个查找 + `null` + 裸字符串共 9 种）；`project scope: a serial lookup without a scope is a TypeError`（list/get/find/subscribe/backpressure/close/write/withFlashSuspended） | 通过 | `test/session-registry-unit.test.mjs`、`test/project-isolation.test.mjs` |
| 3 | close / write 接受 `{ scope }`；越界与未知 id 表现一致（close 返回 false，write 抛 `session/not-found`），RPC 路径/错误码/返回形状不变 | service 层 + RPC 层各一条；`session/close` 新增的 logger 行只写日志 | 通过 | `test/project-isolation.test.mjs`（serial close/write、RPC serial surface） |
| 4 | `session/current` 按调用方 projectKey 筛；筛空返回 `session: null`，绝不回退别的项目 | 本项目回本项目串口会话（SSH 不会被当成 current）、别的项目为 null、无 projectKey 为 null | 通过 | `test/project-isolation.test.mjs:406` |
| 5 | 烧录 `probe/plan/flash/erase` 入口解析一次作用域并据此选会话；「同一时间只允许一个烧录」不变 | 只在本项目会话上开烧录窗口，esptool 收到本项目 `--port`；跨项目 `session/not-found` | 通过 | `test/project-isolation.test.mjs`「flashing picks the session…」 |
| 6 | CLI 不改参数与通道，只补被挡下文案（复评 B1 后在 owner 裁决内加了 `--dsh-session` 透传） | **B1**：`GET /stream` 入口解析作用域并门禁；`tail` 无 `match` 越界帧。CLI `--project` 未新增，协议未改，`scripts/serial-cli.mjs` 只把已有 `--dsh-session` 带进查询串（见第六节行为变化） | 通过 | `test/serial-cli-bridge.test.mjs`「tail only streams sessions of the caller project」 |
| 7 | `test/project-isolation.test.mjs` 补串口用例（列表、按 id 取、current、close、write、**订阅**、烧录选会话）+ SSH 经 RPC close 跨项目关不掉 | 新增 **12** 条；补上复评 N3 点名的**串口订阅**用例；专设「SSH 经 RPC close 也跨项目关不掉」 | 通过 | `test/project-isolation.test.mjs`（12 条串口/SSH 用例） |
| 8 | `test/architecture.test.mjs` 加结构守卫：能拦住「新写一个无 scope 的查找」 | **N1**：改为只允许 `#registry.method(...)` 直接解引用（别名即红）＋ 括号配对取全量实参（跨行也算）；变异 M1（无 scope）、M2（`const alias = this.#registry`）、M3/M5（第二种「最近串口会话」入口）、M4（订阅放宽）全部红，还原即绿 | 通过 | `deliverables/evidence/mutation-guard.log` |
| 9 | 红-绿：先看到失败，再实现到通过 | 第一轮 12 红 → 949 绿（`red-test.log`）；本轮 3 红（B1/B2/B3 守卫）→ 952 绿（`rework-red.log`、`rework-green-final.log`） | 通过 | 两份红日志 + 最终绿日志 |
| 10 | 不抽新模块、不改 SSH 打开流程、不改前端、不改错误码族与路由表形状 | 本轮 `host/` 无新文件；`ssh-profile-service`、`openSshTerminal`、`SERIAL_LOG_ROUTES`、`SERVICE_ERROR_PREFIXES` 零改动；`client.js` 只由 `build-client` 重新生成 `host/project-scope` 区 | 通过 | `git show --stat bf212a3` |
| 11 | 提交落在 worktree 分支，commit 信息中文、风格照 `git log`，不 amend | `8ed5f9f` + 追加 `bf212a3`，两条都在分支上 | 通过 | `git log --oneline -2` |
| 12 | 复评 B2：`wait-online` 建的会话落在调用方项目；`status`/`write` 看得见同一会话；第二次 `wait-online` 不新建 | 新用例：exec `{ session: { id: 'dsh-a' } }` → 本项目列表 1 条、别的项目 0 条；status/write 命中；第二次 `created === false` 且仍 1 条 | 通过 | `test/project-isolation.test.mjs`「wait-online lands the new session…」 |
| 13 | 复评 B3：`requireScope` 只有一份；`#matches` 字符串分支删掉、注释与实现一致；加防重复守卫 | `requireScope` 只在 `host/project-scope.js`；registry 与 service 都 import 它；`#matches` 只剩 `entryVisible`；architecture 的「project-scope 只有一处」新增「`lookups need a scope descriptor` 文案不得重复」断言 | 通过 | `host/project-scope.js:118-140`、`host/session-registry.js`、`test/architecture.test.mjs` |

## 二、异常场景自测

| 场景 | 期望 | 结果 |
|---|---|---|
| 服务查找省略 scope（`listSessions()`、`getSession(id)`、`close(id)`、`write(id,d)`…） | `TypeError`，且不误关任何会话 | 通过 |
| 注册表收到 `{ scope: null }` 或裸字符串 scope | `TypeError`，不当作「全部」 | 通过 |
| **CLI `tail` 用别项目的 sessionId** | HTTP 404 + `session/not-found`，一帧 `match` 都没有 | 通过（B1 新用例） |
| **CLI `tail` 不声明 `--dsh-session`** | 落默认项目，读不到任何项目里的会话 | 通过（B1 新用例） |
| CLI `tail` 用本项目 `--dsh-session` | 200 + 照常出 `match` 帧 | 通过（B1 新用例） |
| 跨项目 close（串口 / SSH，共享入口） | service `false`、RPC `session/not-found`，目标会话仍开着 | 通过 |
| 跨项目 write | `session/not-found`，目标会话没收到字节 | 通过 |
| 跨项目订阅（串口 + SSH） | `session/not-found`；本项目照常拿到退订函数 | 通过（本轮补串口订阅） |
| 跨项目烧录 | `session/not-found`，不借用别的项目会话 | 通过 |
| **`wait-online` 后立刻 `status`/`write`** | 落在调用方项目，能看见、能写；重复调用复用会话 | 通过（B2 新用例） |
| 调用方没有 DSH Session / 没有项目 | 落默认项目（不是全部） | 通过 |
| 非法 payload：`projectKey` 不是字符串 | RPC 端点仍是验证失败 / `session/not-found`，不 500 | 通过 |
| 结构守卫变异（无 scope 查找、注册表别名、第二个入口、订阅放宽） | 全部红，还原即绿 | 通过（同一份 `mutation-guard.log`） |

## 三、涉及文件清单

**首次提交 `8ed5f9f`（12 host + 组合根 + 20 测试）**
- `host/session-registry.js`、`host/serial-service.js`、`host/rpc.js`、`host/flash-tool.js`、`host/agent-tool.js`、`host/session-tool.js`、`host/ssh-tool.js`、`host/stream.js`、`host/ssh-terminal-stream.js`、`host/serial-cli-bridge.js`、`host/operation-result.js`、`index.js`；测试 20 个（见首次自测记录版）。

**复评返工 `bf212a3`（24 文件 +342/−112）**
- `host/project-scope.js`：新增冻结的 `GLOBAL_SCOPE` 与唯一一份 `requireScope`（B3/N5）。
- `host/session-registry.js`：改用 `requireScope`；删掉不可达的字符串作用域分支与相反注释（B3）。
- `host/serial-service.js`：删除本地重复的 `requireScope`/`GLOBAL_SCOPE`，改 import（B3/N5）。
- `host/serial-cli-bridge.js`：`GET /stream` 入口解析作用域 + 订阅前门禁 + 越界 404/`session/not-found`（B1）。
- `host/session-tool.js`：`wait-online` 的 `service.open` 补 `projectKey`/`dshSessionId`（B2）。
- `host/rpc.js`：两处 inline global 换成 `GLOBAL_SCOPE`（N5）。
- `scripts/serial-cli.mjs`：`tail` 把已有 `--dsh-session` 带进 `/stream` 查询串（owner 裁决，B1）。
- `client.js`：`build-client` 重新生成 `host/project-scope` 区（新增导出进产物），同一次构建。
- `test/architecture.test.mjs`：两条守卫重写（别名/跨行/命名模式）＋「scope 规则文案不得重复」断言（N1/B3）。
- `test/project-isolation.test.mjs`：串口订阅、wait-online 落点（N3/B2）。
- `test/serial-cli-bridge.test.mjs`：跨项目 `tail` 用例（B1）。
- `test/intermittent-tools.test.mjs`：`wait-online` 的 open 选项补 `projectKey` 断言（B2 的行为可见处）。
- 其余 11 个测试文件：把各自的 `const GLOBAL = resolveScope({ level: 'global' })` 换成 `GLOBAL_SCOPE as GLOBAL`（N5）。

**复用（未新增重复实现）**：作用域词汇、`requireScope`、`GLOBAL_SCOPE` 都只有 `host/project-scope.js` 一份；串口查找仍只有 `findSerialSession`；`sessionNotFoundCopy` 仍是越界文案的唯一出口。

**证据文件**：`deliverables/evidence/{baseline-test,red-test,rework-red,mutation-guard,rework-green-final}.log`。

## 四、未覆盖项 / 遗留问题

1. **真端口/真设备未回归**（决定 11：硬件验收另走）。本卡全部用假 session 覆盖。
2. **`docs/ARCHITECTURE.md` 与 `CONTEXT.md` 在 `.gitignore` 内**，不在提交里。需要 owner 本地改两处：① `docs/ARCHITECTURE.md` 第 146 行「`scope` 为 `undefined` 表示不筛」已与本实现相反；② 守卫表补两行（注册表查找必须带 scope / 找串口会话只有一个入口）。为了让仓库内 `architecture.test.mjs` 的「L0 文档清单」守卫能跑，本 worktree 从主仓拷了本地副本（未提交）。
3. **`GLOBAL_SCOPE` 之外还剩一处 inline**：`test/scope-level.test.mjs` 里的 `resolveScope({ level: 'global' })` 是在测 `resolveScope` 自己的契约（`global` 级语义），不是 Host「看全部」的调用点，故意保留。
4. **N4/N6/N7 按指示未动**：`executionScope` 的模块归属、SSH 工具统一到 `executionScope`、终端指标方法收 scope 都留给下一张卡。
5. **CLI 脚本的 4 行改动没有独立的进程级用例**：行为由 `serial-cli-bridge` 的 HTTP 用例钉住（越界 404 / 本项目出帧）；`scripts/serial-cli.mjs` 只做参数透传，`serial-cli-args`/`serial-cli-launcher` 既有用例全绿。
6. **面板侧未改**（按方案）：`session/current` 的 `session: null` 由 `serial-log-model` 的 `setProjectKey` 重列自行收敛。

## 五、复评返工记录（逐条红-绿）

**B1 CLI 读通道**
- 红：`deliverables/evidence/rework-red.log` → `serial CLI bridge: tail only streams sessions of the caller project` 失败（旧代码 200 + `match` 帧）。
- 绿：`rework-green-final.log` 通过；`mutation` 之外的实现是 `host/serial-cli-bridge.js::handleStream` 的「解析作用域 → `findSerialSession`/`getSession` 门禁 → 才允许订阅」，越界回 `404` + `session/not-found` + `sessionNotFoundCopy`。

**B2 wait-online 落点**
- 红：`rework-red.log` → `project scope: wait-online lands the new session in the caller project` 失败（本项目列表为空、status 为 null、第二次又新建）。
- 绿：`service.open` 补 `projectKey`（有 `dshSessionId` 时一并带上）后通过；`test/intermittent-tools.test.mjs` 的 open 选项断言同步补上 `projectKey: DEFAULT_PROJECT_KEY`。

**B3 规则只有一份**
- 红：`rework-red.log` → `architecture: the project-scope rule lives only in project-scope.js` 失败（`host/serial-service.js` 与 `host/session-registry.js` 各有一份同义报错）。
- 绿：`requireScope` 只在 `host/project-scope.js`；registry `#matches` 的字符串分支删除（决定 9 的「内部兼容」明确退役，注释与实现一致）。

**N1 守卫强度**（`mutation-guard.log`，同一份「红 → 还原 → 绿」）
- M1 新增无 scope 的 `#registry.get('probe')` → `not ok`，offender `host/serial-service.js: #registry.get('probe')`；还原后 13/13 绿。
- M2 `const alias = this.#registry; alias.get(sessionId)` → `not ok`，offender `#registry is dereferenced somewhere other than #registry.method(...)`；还原后绿。
- M3 新增 `findActiveSerialSession()`（内部调 `#registry.active(SESSION_KINDS.SERIAL, …)`）→ 唯一入口守卫红（`only findSerialSession may ask the registry for "the latest serial session"`，`2 !== 1`）；还原后绿。
- M5 新增 `findActiveSerialSession()`（用 `byKind(SERIAL).at(-1)`，不调 `active`）→ offender 同时命中「命名模式」与「自己排序找最新」两条；还原后绿。
- M4 把串口 `subscribe` 的门禁放宽成 global → 串口订阅用例红（`Missing expected exception (isNotFound)`）；还原后绿。

**N2 变异证据**：`mutation-guard.log` 每段都是「变异→红→还原→绿」，不再依赖另一份日志拼证据。

**N3 数字与覆盖**：`project-isolation` 新增从 10 条更正为 12 条（补串口订阅 + wait-online）；全量新增 17 条，952 − 935 = 17。

**N5 单一写法**：`host/project-scope.js` 导出 `GLOBAL_SCOPE`；`host/serial-service.js`、`host/rpc.js` 与 11 个测试文件全部改用它，`host/` 内不再出现 inline `resolveScope({ level: 'global' })`。

## 六、行为变化（复评要求申报）

1. **CLI `tail` 的可见范围**：从「只按 sessionId 取行、无视项目」变为「按调用方作用域门禁」。
   - 越界 → HTTP 404 + `session/not-found` + `sessionNotFoundCopy`；
   - **owner 裁决**：允许 `scripts/serial-cli.mjs` 把它本来就有的 `--dsh-session` 带进 `/stream` 查询串——不新增参数、不改协议、不改 CLI 的通道形状；
   - 推论：CLI 不带 `--dsh-session` 时 `tail` 只看默认项目（此前看全部），与其他 CLI 动作（`status`/`read`/`write`）口径一致。
2. **`wait-online` 的会话落点**：从默认项目改为调用方项目；`exec` 未命名项目时显式落默认项目（会话 meta 多一个 `projectKey` 字段，`test/intermittent-tools.test.mjs` 的 open 断言随之更新）。
3. **注册表不再接受裸 projectKey 字符串**：`#matches` 的字符串兼容分支删除（评审建议①），拒绝形式是 `TypeError`。
4. **`GLOBAL_SCOPE` 单一写法 + `client.js` 重新生成**：`host/project-scope.js` 的生成区进入产物，`client.js` 由 `node scripts/build-client.mjs` 重建（`client.js` 里只有该生成区 +26 行）。
