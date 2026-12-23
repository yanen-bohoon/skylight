# 评审报告 · U-serial-scope-funnel 串口会话查找按项目收口（item 31）

- 结论：🔴 **退回重做**
- 评审对象：`serial-scope-funnel` 分支提交 `8ed5f9f271eae513fe52660cc3ebb7314c8d94b8`（基线 `0331efc`，32 文件 +911/−371）
- 自测记录：`deliverables/U-serial-scope-funnel-自测记录.md`；证据 `deliverables/evidence/{baseline-test,red-test,green-test-final,mutation-guard}.log`
- 评审方式：只读评审，未改任何代码/测试；逐行对照 `CONTEXT.md`、`docs/ARCHITECTURE.md` 与 owner 冻结的十二个决定；另用两个一次性探针（落在 `%TEMP%`，未进仓库）复核两处行为。

## 评审范围（文件清单）

**生产代码（12 + 组合根）**
`host/session-registry.js`、`host/serial-service.js`、`host/rpc.js`、`host/flash-tool.js`、`host/agent-tool.js`、`host/session-tool.js`、`host/ssh-tool.js`、`host/serial-cli-bridge.js`、`host/stream.js`、`host/ssh-terminal-stream.js`、`host/operation-result.js`、`index.js`（另只读核对未改动的 `host/project-scope.js`、`host/caller-scope.js`）

**测试（20）**
`test/project-isolation.test.mjs`、`test/session-registry-unit.test.mjs`、`test/architecture.test.mjs`，以及 17 个调用点迁移文件（`agent-tool` / `flash-tool` / `host-rpc` / `intermittent-service` / `intermittent-tools` / `log-persist` / `operation-result` / `serial-service` / `session-project-record` / `session-tool` / `ssh-terminal-archive-service` / `ssh-terminal-input-arbiter` / `ssh-terminal-performance` / `ssh-terminal-reconnect` / `ssh-terminal-rpc` / `ssh-terminal-service` / `ssh-terminal-stream`）

**范围核对（零改动确认）**：`client-src/`、`client.js`、`scripts/`、`host/ssh-profile-service.js`、`SERIAL_LOG_ROUTES`、`SERVICE_ERROR_PREFIXES`、四个投影 —— 均零改动（`git diff --name-only 0331efc 8ed5f9f` 与分段 diff 已核对）。

---

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| B1 | `host/serial-cli-bridge.js:349-351`、`:513-577`（关键在 `:577` `service.onLine(onLine)`） | **CLI 的读通道（`serial-cli tail` → `GET /stream`）根本没有接作用域**：`handleStream` 不解析 `dshSessionId`/`projectKey`，直接订阅 `service.onLine`（全 Host 所有会话的行），只用 `sessionId` 过滤。任何持有 token 的调用方（CLI 就是给 Agent 后台脚本用的）把别项目的 `sessionId` 填进来，就能读到那个项目的日志内容。我用探针实测：会话属于 `project-a`，调用方不带任何项目字段，`GET /stream?sessionId=<project-a id>&pattern=SECRET` 返回 HTTP 200 + `{"type":"match","line":{"text":"SECRET-LINE-OF-PROJECT-A"}}`。 | 决定 1「读、关、写、烧录、CLI 一次收口」；决定 3「省略不等于看全部」；ARCHITECTURE:149「流也是读」——本次只把两条 WebSocket 接上了，CLI 自己的 NDJSON 流漏了，正是「列表挡住了、猜个 id 照样能读」的读出口。自测记录第四节也没申报这一条。 | 在 `handleStream` 入口按查询串的 `dshSessionId`/`projectKey` 调一次 `resolveScope`（和 `handleRpc:369-378` 同一套衍生规则），订阅前用 `service.getSession(sessionId, { scope })`（或 `findSerialSession`）门禁，越界回 `session/not-found` 与 `sessionNotFoundCopy` 文案，**不要**再直接上 `onLine`。要让「本项目能 tail」成立，需把 CLI 已有的 `--dsh-session`（`scripts/serial-cli.mjs:555-565` 目前没带）带进查询串——这不新增参数，但属于「改不改通道」的口径问题，请 owner 在决定 6 的边界上点头；若坚持不动 `scripts/`，则只能退化为「不写项目=默认项目」，需在报告里如实写清 CLI tail 的可见范围变化。补用例：A 项目 tail B 项目会话 → 拿不到任何 `match` 帧。 |
| B2 | `host/session-tool.js:238-247`（`waitOnline` 里的 `service.open({...})`） | **`serial_session wait-online` 建出来的会话没有落在调用方项目里**：这条 `open` 既没传 `projectKey` 也没传 `dshSessionId`，`SerialLogService.open` 只能记成默认项目（`serial-service.js:560-567` + `#projectKeyOf:231-236`）。结果是「自己开的会话，自己项目看不见」：我注入与 `index.js` 相同的 `setCallerScopeResolver` 后实测——caller 在 `project-a`，`wait-online` 建会话 `session-object-2` 出现在 `io-workbench-default`、`project-a` 列表为空；随后 `status` 返回 `null`、`write` 返回 `session/not-found`；**再调一次 `wait-online` 又新建了 `session-object-4`**（同一 stableId 的第二条会话）。 | 与本次对 CLI open 的修复同一条原则（`serial-cli-bridge.js:410-413` 注释「会话要落在调用方项目里」），`service.open` 已经从 `dshSessionId` 能推项目，只差这一处没把 `scope` 传下去；这是「作用域上线、open 落点没跟上」造成的回归（基线里读不筛，所以此前不可见）。决定 4 的「不静默代劳」、决定 10「一次做完」不成立。 | 在 `waitOnline` 的 `service.open({...})` 里补 `projectKey: scope.projectKey`（与 CLI 一致），需要 `dshSessionId` 时再补 `dshSessionId: scope.dshSessionId`。补用例：用自测记录里已在用的 exec 形状 `{ session: { id: 'dsh-a' } }`，`wait-online` 之后 `status`/`write` 必须看得见同一会话，且第二次 `wait-online` 不得再开一条。 |
| B3 | `host/serial-service.js:29-36`（`requireScope`）、`host/session-registry.js:57-64`（`#scopeOf`）、`host/session-registry.js:66-72`（`#matches` 的字符串分支与注释） | **同一条「查找必须带 scope 描述符」的规则被写了两份**，两个函数逻辑逐字相同、报错句几乎逐字相同（只差前缀 `SessionRegistry`/`session`），日后必然漂移；同时 `#matches` 里的「字符串作用域」分支在 `#scopeOf` 先拒之后**永远不可达**，而它的注释仍写「A string is a project key from an internal caller」，与决定 9「`projectKey` 字符串只在 registry 内部兼容」正相反（实现比决定更严，把内部兼容也一并关掉了）。 | ARCHITECTURE:145「词汇放在 L0：`resolveProjectKey` / `scopeAllows`。规则只有一处，别在调用点各写一遍」；决定 5 允许改现有模块、不允许新增模块，因此把这条规则搬进 `host/project-scope.js` 并不越界。现有守卫 `test/architecture.test.mjs:228-242` 只查 `'io-workbench-default'`、`RESERVED_PROJECT_KEYS` 两个字面量，拦不住这种重复。 | `host/project-scope.js` 导出 `requireScope(scope)`（或 `assertScope`），`session-registry.#scopeOf` 与 `serial-service.requireScope` 都改为调用它；然后二选一：① 删掉 `#matches` 的字符串分支和那句注释（明确「字符串已不兼容」）；② 让 `requireScope` 接受字符串、由 `#matches` 继续按内部 project key 处理，把决定 9 的「内部兼容」真落地。同时给 `architecture: the project-scope rule lives only in project-scope.js` 加一条「禁止重复 `need a scope descriptor` 文案」的断言。 |

> 说明：B1 与 B2 都是可复现的行为缺陷（探针输出见文末「实测记录」），B3 是重复实现 + 与冻结决定相反的注释，按角色模板「重复实现一票否决」列阻塞，修复成本很小。

---

## 二、非阻塞建议（可选优化）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N1 | `test/architecture.test.mjs:266-280`、`:282-295` | 两条守卫都比声明弱：①「lookup 必须带 scope」的正则只匹配 `#registry.<method>(` 且要求 `scope` 出现在**同一行**，`const r = this.#registry; r.get(id)` 或跨行调用都能绕过（跨行还会误报）；②「唯一入口」只禁 `getActiveSession` 这一个**名字**，一个新写的 `findActiveSerialSession()` 或 `#registry.byKind(SERIAL).at(-1)` 照样通过，且只扫 `serial-service.js` 一个文件。 | 守卫的价值是拦住「下一个人」；现在的两条是命名约定，不是结构不变量。可把 `#registry` 收进一个私有 `#lookup(method, options)`，守卫只需查这一处是否强制 scope；或在 ② 里改为「`host/` 内任何 `/^(get|find)Active\w*Serial/` 命名都失败」。 |
| N2 | `deliverables/evidence/mutation-guard.log`（48 行） | 一条完整的变异记录应当是「红 → 还原 → 绿」。现在这个文件只有红（架构 13 例中 1 红，`host/serial-service.js: #registry.'probe');`），还原后的绿依赖 `green-test-final.log` 间接证明。 | 证据链要能一段自证；下次把变异后的红与还原后的绿写进同一个 log。 |
| N3 | 提交信息、自测记录第 7/13 条 | 口径与实际不符：提交信息写「新增 11 条串口隔离用例」，实际 `test/project-isolation.test.mjs` 新增 **10** 条；全量新增是 14 条（10 + `session-registry-unit` 2 + `architecture` 2），与 935→949 对得上。另外决定 7 点名的「订阅」没有**串口**用例，只有既有 SSH 订阅用例被迁移。 | 数字对不上会让复评和下一张卡都失去基准；补一条 `service.subscribe(serialId, ..., { scope: 别项目 })` → `session/not-found` 即可对齐决定 7。 |
| N4 | `host/operation-result.js:189-206`（`executionScope`） | 它属于「调用方解析」，而 `CONTEXT.md`「操作结果」只把错误码白名单与四个投影划给这个模块，`docs/ARCHITECTURE.md` 也说「参数解析与动作分发留在各自适配器」。它目前**不构成重复**（三个工具各写一遍才是重复），而且是纯函数、与同文件的 `executionSessionMeta` 同源，所以不阻塞；但模块职责边界需要一句话的交代。 | 二选一：把 `executionScope` 挪到 `host/caller-scope.js`（它就是「哪个项目、代谁行事」的家），或在 `CONTEXT.md`/`ARCHITECTURE.md` 里补一句「`operation-result` 也拥有执行上下文解析」，让文档与代码一致。 |
| N5 | `host/serial-service.js:23`、`host/rpc.js:882`、`:1106`、`host/stream.js:152`、`host/ssh-terminal-stream.js:185` | 「全局」现在有五种写法（一个常量 + 四处 inline `resolveScope({ level: 'global' })`）。 | 从 `project-scope.js` 导出一个冻结的 `GLOBAL_SCOPE`，全仓只此一份，既好 grep 又不会有人写成 `{ level: 'Global' }`。 |
| N6 | `host/ssh-tool.js:843` | SSH 工具仍走 `resolveScope({ ...executionSessionMeta(exec) })`，没有像三个 serial 工具那样**先问 Host 的 DSH Session 表**（`executionScope`）。提交信息说「和 RPC 漏斗同一套规则」，实际只对 serial 半边成立；同一个 Agent 在 `serial_log` 与 `ssh_terminal` 下可能落到不同项目（exec 只有 `dshSessionId`、没有 cwd 时最明显）。 | 决定 12 只要求用例覆盖 SSH 的 close，所以不阻塞；但既然 `resolveCallerScope` 已经注入到工具层，把 SSH 工具也统一到 `executionScope(exec, resolveCallerScope)` 成本很低，或至少在注释里写明为何 SSH 不查 store。 |
| N7 | `host/serial-service.js:781-866`、`:942`（`getTerminalStats` / `noteTerminalOutputDropped` / `getTerminalSnapshot` / `writeTerminalInput` / `resizeTerminal` / `archiveSshTerminal` 用 `GLOBAL_SCOPE`） | 已申报为遗留（自测记录第四节第 4 条），口径也对：门禁在上一层适配器（`rpc.js` 的 `scopeDeniesSession`、`ssh-tool` 的 `resolveSession`），id 是「已经过调用方门禁」的。但它们正是 ARCHITECTURE 警告的「谓词长在调用点」——保护写在调用方，服务本身来者不拒。 | 不要求本卡改；下一张卡动这块时给它们收 `{ scope }` 描述符、把 `scopeDeniesSession` 降级成「没有就拒绝」，链条就闭环了。 |

---

## 三、检查项核对

| 检查项 | 结果 |
|---|---|
| **契约一致性** | 🟢 路由表 `SERIAL_LOG_ROUTES`、路径、`SERVICE_ERROR_PREFIXES`、四个投影、`close` 的 `false` 形状、`session/current` 的 `{projectKey, session}`、`session/list` 的 `{projectKey, sessions}` 全部零改动；跨项目 close 仍是 `false` → RPC `session/not-found`，write 仍 `session/not-found`，没有新错误码、没有改返回结构。唯一新增分支是 `session/close` 对**非法** `projectKey` 回既有的 `session/validation-failed`（不是越界，不与决定 2 冲突）。 |
| **范围合规** | 🟢 `client-src/`、`client.js`、`scripts/`、`ssh-profile-service`、`openSshTerminal` 分支矩阵、`cordis.patch.yml` 零改动；无改名、无格式化噪声；`index.js` 只挪了一行（把 `flashTool` 建在 `resolveCallerScope` 之后）并给三个工具多传一个依赖。无夹带重构。 |
| **无重复实现** | 🔴 `requireScope` 与 `SessionRegistry#scopeOf` 是同一规则两份（B3）；`#matches` 字符串分支死代码。其余新增物（`executionScope`、`callerScopeOf`、`GLOBAL_SCOPE`、`sessionNotFoundCopy`）都是**去重**而非重复：`executionScope` 替三个工具各写一遍、`callerScopeOf` 替掉旧的 `payloadProjectKey`、`sessionNotFoundCopy` 替两处一模一样的文案；作用域词汇仍只有 `project-scope.js` 一处。 |
| **简洁无过度封装** | 🟢 没有新模块、没有为单一用途抽象；`findCallerSession`/`activePortPath` 是薄封装。唯一可议的是 N4 的放置，非重复、非过度。 |
| **注释规范** | 🟡 关键处都有「为什么」的中文/英文注释（`#scopeOf`、`findSerialSession`、close 的 logger、CLI 的 open 落点），没有逐行废话。扣分点：`session-registry.js:68-69` 的注释与实现相反（B3）；`serial-service.js:964-966` 的 JSDoc 把 `{ scope }` 写成可选，实际缺失即抛 `TypeError`，建议标 `@param {...} options`（必填）以免读者误用。 |
| **边界异常** | 🟢 解析 scope 的地方几乎都包了 `try/catch`：`scopeDeniesSession`（非法 payload → 视为越界）、`ssh/terminal/active`、`ssh/terminal/archive`、`stream` 两处升级（抛错则拒绝升级）；`listSessions/getSession/subscribe/backpressure/close/write/withFlashSuspended/findSerialSession` 缺 scope 一律 `TypeError` 且不误关会话（有用例）。B2 是「落点」而非异常处理问题。 |
| **安全风险** | 🔴 一处越权读：CLI `/stream` 未接作用域（B1），把「读」的收口撕开一个口子。其余：`logger.warn` 只进 Host 日志、不改变响应（越界与未知同形，不能当 oracle 用）；`ports/list` 与 `session/close` 诊断用 global 的两处是物理端口互斥/Host 内部记账，响应里不泄漏跨项目信息；`projectKey` 作为对象键的保留字/长度校验仍在 `project-scope.js` 一处。 |

---

## 四、复评要求

1. **修完 B1、B2、B3**，并各自带回证据：
   - B1：新增用例「项目 A 的 caller 去 `tail` 项目 B 的会话 → 无 `match` 帧」，红在旧代码；
   - B2：新增用例「`{ session: { id } }` 的 exec 下 `wait-online` 后 `status`/`write` 能看见同一会话，第二次 `wait-online` 不新建」；
   - B3：`requireScope` 只剩一份（在 `project-scope.js`），`#matches` 要么删字符串分支、要么让「registry 内部兼容」真的可用，注释与实现一致；顺手加一条防重复的守卫。
2. **更新自测记录**：新增用例条数改成实际值；把「未申报的行为变化」补齐（CLI tail 的读范围、wait-online 的落点）。
3. **复评输入**：追加提交的 `git show --stat`、一条含「红 → 还原 → 绿」的 mutation transcript、`npm test` 全绿日志（例数 ≥ 949 + 新增）。
4. **复评只审差异与阻塞项闭环**，已通过的契约/范围/迁移部分不重审；B2、B3 的修复请顺带把 section 一 里点到的两处文件行号在 diff 中圈出来，便于对位。
5. 若 owner 对「CLI tail 是否需要把 `--dsh-session` 带进查询串」另有裁决（决定 6 的边界），把裁决写进自测记录，复评按裁决复核。

---

## 五、必须明确回答：实现有没有偏离十二个冻结决定？

**有偏离：3 处（决定 1 未达成、决定 9 被收紧成死代码、决定 6 因「不改通道」而只覆盖了 close/read 的文案），另有 1 处不在十二决定内、但由本次收口引发的回归（B2）。**

| 决定 | 判定 | 依据（行） |
|---|---|---|
| 1 读、关、写、烧录、CLI 一次收口 | **未达成** | RPC 读（current/list）、两条 WS 流、工具、烧录、close/write 都收了；但 CLI 读通道 `GET /stream` 未收（B1，`serial-cli-bridge.js:349-351`、`:577`）。 |
| 2 越界一律 `session/not-found`；close 保持 false、不新增错误码 | 达成 | `serial-service.close:972-975`（false）、`rpc.js:1088-1110`（not-found，真实原因只进 `logger.warn`）、`write:1053-1057`、`flash-tool` 全部 `session/not-found`、两条 WS 流 `session/not-found`。`session/close` 新增的 `session/validation-failed` 只用于**非法 projectKey**，不是越界语义。 |
| 3 查找族不得省略 scope；Host 内部看全部显式写 global | 达成 | 14 个查找/订阅方法全部 `requireScope`；`host/` 内 26 处 `#registry.*` 全部带 scope；Host 内部 14 处显式 global（`serial-service` 12 处 + `rpc` 2 处，逐处判定见「检查项核对 · 安全风险」，均为记账/物理端口/已过门禁的 id）。 |
| 4 烧录按调用方项目选会话、不静默代劳 | 达成 | `flash-tool.js:204-208、770-779、793-819` 入口一次 `executionScope`，`findCallerSession` 贯穿 probe/plan/flash/erase，跨项目回 `session/not-found`，`withFlashSuspended` 带 scope，单烧录语义未动。 |
| 5 不抽新模块 | 达成 | `git diff --name-only` 无新文件；`caller-scope.js` 为既存。 |
| 6 CLI 不加 `--project`，只改被挡下的文案 | 达成（但覆盖面不足） | `scripts/` 零改动、`--project` 未新增、close/read 文案已改（`serial-cli-bridge.js:279-284`）。但「被挡下」的前提没覆盖 tail（B1）——若修 B1 需要把已有的 `--dsh-session` 带进 tail 查询串，请 owner 明确这算不算「改通道」。 |
| 7 守卫两条：project-isolation 补串口用例 + architecture 结构守卫 | 达成 | `test/project-isolation.test.mjs` +10 条（列表/按 id/current/close/write/flash/三工具 exec/RPC 表面/SSH close）；`test/architecture.test.mjs:266-295` +2 条。强度不足见 N1，条数口径见 N3。 |
| 8 唯一入口 `findSerialSession`、删 `getActiveSession`、九调用点迁移 | 达成 | `host/` 内 `getActiveSession` 0 处；`#registry.active(SESSION_KINDS.SERIAL` 全仓只有 `findSerialSession:614` 一处；直接替换点为 rpc 1 + flash 4 + agent 1 + session-tool 3（`write` 原本就用 `findSerialSession`），与提交信息一致。 |
| 9 统一收 `{ scope }` 描述符；`projectKey` 字符串只在 registry 内部兼容 | **部分偏离（收紧方向）** | 描述符统一做到了；但「registry 内部兼容字符串」没有落地：`#scopeOf:57-64` 先拒绝字符串，`#matches:70` 的字符串分支成了死代码，`:68-69` 的注释还写着它有效（B3）。这是**比决定更严**，不是放宽；影响是死分支 + 自相矛盾的注释，不改运行时行为。 |
| 10 一次做完 | **基本达成、有漏** | 十二个决定的行为面都动了，但 B1（读）与 B2（新建会话落点）漏了，导致「一次做完」不成立。 |
| 11 不动硬件验收 | 达成 | 无真端口/真设备相关改动；自测记录第 1 条如实申报。 |
| 12 用例覆盖 SSH 那半（close 是共享入口） | 达成 | `test/project-isolation.test.mjs:443` 的 `RPC close cannot close an SSH terminal of another project`（A 关 B 的 SSH → `session/not-found`，B 仍可读，B 自己关成功）。 |

---

## 附：实测记录（本次评审）

**1）`npm test`（本机实跑，非引用开发者日志）**

```
ℹ tests 949
ℹ pass 949
ℹ fail 0
ℹ duration_ms 95591.4327
```

949 例全绿，与自测记录一致；耗时有差（自测 91.5s，本次 95.6s），不影响结论。基线 935 例由 `deliverables/evidence/baseline-test.log` 佐证。测试输出里能看到 `[serial-log] session/close not-found: session belongs to another project id=…` 两行——是决定 2 要求的 logger 落点，正常。

**2）探针 A：`serial_session wait-online` / `open` 的落点（对应 B2）**

注入与 `index.js` 相同的 `setCallerScopeResolver`，caller 在 `project-a`：

```
wait-online #1 created: session-object-2 | project-a: [] | default: [ 'session-object-2' ]
wait-online #2 ok: true created: true session: session-object-4 | default: [ 'session-object-2', 'session-object-4' ]
write by id from project-a: false session/not-found
status from project-a: null
open action ok: true | project-a: [ 'session-object-6' ] | default: [ ... ]
```

结论：`open` 因 `#projectKeyOf` 能从 `dshSessionId` 推项目而正确；只有 `waitOnline` 里那次 `service.open` 没带项目，掉进默认项目、且重复开会话。

**3）探针 B：CLI `tail` 跨项目读（对应 B1）**

会话属于 `project-a`，调用方不带任何项目字段：

```
HTTP 200
body: {"type":"ready","sessionId":"serial-1"} | {"type":"match","sessionId":"serial-1","index":1,"line":{"text":"SECRET-LINE-OF-PROJECT-A"}} | {"type":"done","sessionId":"serial-1","matches":1}
```

结论：`GET /stream` 无视项目作用域，读到 `project-a` 的行内容。

**4）其余核对**：`git diff 0331efc 8ed5f9f -- host/rpc.js` 中无 `path:`/`method:`/`endpoint:` 变更（路由表零改动）；20 个测试文件的 `−/+` 行逐条比对，除自测记录第 42-48 行申报的 5 条外都是机械迁移，**未发现削弱隔离语义的断言改写**；`mutation-guard.log` 的红与 `green-test-final.log` 的绿能对上同一处变异，但不在同一份日志里（N2）。

---

# 复评 · U-serial-scope-funnel（返工提交 `bf212a3`）

- 结论：🟢 **通过**（本轮无阻塞项；上一份报告 3 条阻塞项全部闭环）
- 复评对象：`bf212a3e0c137b751ba2baf82d94e4d7c064a706`（追加在 `8ed5f9f` 之后，24 文件 +342/−112，未 amend 前一提交）
- 复评范围：`git diff 8ed5f9f..bf212a3` 全量 + 上一份报告点名的 B1/B2/B3 与 N1/N2/N3/N5 闭环；已通过的契约、范围、迁移部分不重审
- 评审方式：只读；`npm test` 与两条漂移测试实跑；两个 `%TEMP%` 一次性探针复核 B1/B2；另用一段复刻守卫逻辑的探针（只读分析，未改仓库）逐形态验证 N1

## 一、逐条闭环判定

| # | 项 | 判定 | 证据（行号） |
|---|---|---|---|
| 1 | B1 CLI 读通道 | **通过** | 入口解析在 `host/serial-cli-bridge.js:541-556`：`resolveCallerScope(dshSessionId)` 优先、`projectKey` 查询串兜底、`dshSessionId` 一并送进 `resolveScope`，与 `/rpc` 的 `handleRpc:369-378` 同一套衍生规则；门禁在 `:558-563`（`findSerialSession({ sessionId, scope })`，老 service 回退 `getSession`），未命中即 `404` + `session/not-found` + `sessionNotFoundCopy`；订阅仍走 `onLine`，但 listener 只在已门禁的那个 id 上出帧（`:566-577` 未改）。我探针实测三态：不带项目字段 → 404 + `session/not-found`、别项目 `dsh-b` → 404、本项目 `dsh-a` → 200 且拿到 `match` 帧；`pattern`/`sessionId` 过滤都在门禁之后，一帧都拿不到。用例：`test/serial-cli-bridge.test.mjs:261`（真实 bridge + 真实 service 的 HTTP 用例）。 |
| 2 | B2 wait-online 落点 | **通过** | `host/session-tool.js:245-250` 给 `service.open` 补 `projectKey: scope.projectKey`，`dshSessionId` 有就一并带；`SerialLogService.open` 的 `#projectKeyOf` 优先用显式 key，所以落点跟随调用方。用例 `test/project-isolation.test.mjs:492`（真实工具入口 + 真 service，断言本项目列表只有它、别项目 0 条、`status`/`write` 命中、第二次 `created === false` 且仍 1 条）。我探针复跑同结论：`project-a: ['obj-2'] | default: []`、`status: obj-2`、`write ok: true`、第二次 `created: false`。 |
| 3 | B3 规则只有一份 | **通过** | `requireScope` 唯一定义在 `host/project-scope.js:130-137`；`host/session-registry.js:1` 导入、`:66`/`:89` 调用，`#matches:60-63` 只剩 `entryVisible`，字符串分支与「字符串来自内部调用方」那句相反注释已删除；`host/serial-service.js:2` 改 import，本地那份 `requireScope`/`GLOBAL_SCOPE` 删除。防重复断言在 `test/architecture.test.mjs:238`（`lookups need a scope descriptor` 文案不得出现在别的 host 文件），而 `deliverables/evidence/rework-red.log` 第 1 行的红正是这条守卫（两份同义报错时红），证明它真会响。 |
| 4 | N1 守卫强度 | **通过（有残留，见遗留 L1）** | 我逐形态复刻守卫跑了一遍：`const r = this.#registry; r.get(id)` → 红（解构 `const { get } = this.#registry` 也红）；跨行无 scope → 红、跨行有 scope → 绿（无误报，`callArgsOf` 括号配对，`:276-296`）；`findActiveSerialSession` → 红（命名模式 `:325`）；一行 `byKind(SERIAL).at(-1)` → 红；两条守卫都遍历 `hostFiles()`（`:73` 递归列 `host/`），不再只看 `serial-service.js`。`mutation-guard.log` 五段各自「变异→红→还原→绿」（M1 无 scope / M2 别名 / M3、M5 两种第二入口 / M4 订阅放宽）。**残留**：把 `byKind(SESSION_KINDS.SERIAL)` 的结果留到下一行再 `.at(-1)`/`[len-1]`、且 helper 名不含 `Active`/`Serial` 时不红——这是「命名约定」而不是结构不变量，详见 L1。 |
| 5 | N3 用例与数字 | **通过** | 串口跨项目订阅用例 `test/project-isolation.test.mjs:472-490` 真的走 `service.subscribe(idB, () => {}, { scope })`（越界 `session/not-found`，本项目拿到退订函数）。数字对得上：`project-isolation` 现 23 条（新增 12，`10 + 串口订阅 + wait-online`）、全仓新增 17（12 + registry 2 + architecture 2 + CLI 1），`935 + 17 = 952`；我实测 952。 |
| 6 | N5 `GLOBAL_SCOPE` 单一写法 | **通过** | 唯一导出 `host/project-scope.js:118`；`host/` 内除定义本体与报错文案外已无 inline `resolveScope({ level: 'global' })`（我 grep 过，`rpc.js:882`/`:1106` 都换成 `GLOBAL_SCOPE`）；测试 19 处引用同一导出，唯一保留的字面量在 `test/scope-level.test.mjs:19`，那是在测 `resolveScope` 自己的契约，保留正确（自测记录第四节 3 已申报）。 |
| 7 | 新增风险面（scripts / client.js） | **通过** | `scripts/serial-cli.mjs:563-567` 只在 `tail` 的查询串上 `params.set('dshSessionId', …)`，用的是本来就有、`status`/`read`/`write` 已在用的 `--dsh-session`；CLI 的 `parseArgs:64-82` 是通用 `--flag value` 解析，没有新参数、没有改协议，`git diff --stat -- scripts/ client-src/` 只有这一个文件 5 行。`client.js` 只有一个 hunk（+26 行），整段落在 `@client-src:host/project-scope` 生成区（`client.js:4-165`，新增块在 117-142）；我跑 `node scripts/build-client.mjs` 得 `generated regions already up to date`，`git status` 无变化 → 提交里的 `client.js` 与构建产物一致；`test/client-src-drift.test.mjs` + `test/esp-log-drift.test.mjs` 单跑 8/8 绿（含 `client.js embeds an exact copy of host/esp-log.js`）。副作用：Client 产物多带 `GLOBAL_SCOPE`/`requireScope` 两个 Host 侧符号（共享生成区必然如此，26 行死代码），自测记录已说明，不算缺陷。 |
| 8 | `npm test` 实测 | **通过** | 我本机实跑：`tests 952 / pass 952 / fail 0 / duration_ms 95185.7276`（95.2s），与自测记录 952 例绿一致（其 100.9s 只是机器噪音）。 |

## 二、仍存在的遗留（只列真实剩余，均非阻塞）

| # | 位置 | 遗留 | 建议 |
|---|---|---|---|
| L1 | `test/architecture.test.mjs:324-358`（唯一入口守卫） | 仍有一个形态能绕过：`const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });` 换行后 `return list.at(-1);`，且 helper 名不含 `Active`/`Serial`（我复刻守卫实测为绿）；同理 `list[list.length - 1]`。另外别名规则会把合法的 `#registry.size`（当前无人使用）和字符串字面量里的 `#registry` 误判为红。 | 下一张卡把「最近一条串口会话」改成显式允许列表：`byKind(SESSION_KINDS.SERIAL` 全仓只允许 3 处（`open` 查重、`findSerialSession` 按 `stableId`、presence 巡检），其余一律红；别名规则加一条 `#registry.size` 豁免或改成「解引用必须紧跟 `(` 形式的方法名」。 |
| L2 | `docs/ARCHITECTURE.md:146`、守卫表；owner 冻结决定 9 的原文 | 文档仍与实现相反：`scope` 为 `undefined` 表示「不筛」那句要改成「必须显式传，Host 内部写 `GLOBAL_SCOPE`」；守卫表还缺「注册表查找必须带 scope」「找串口会话只有一个入口」两行。另外决定 9 的「`projectKey` 字符串只在 registry 内部兼容」本轮已明确退役（现在裸字符串一律 `TypeError`，自测记录第四节 3 已申报），owner 需把决定原文同步，否则文字继续与代码相反。 | 这两处都在 `.gitignore` 的本地文档里，按仓库约定由 owner 本地改，不进提交；建议与合并同一批做完。 |
| L3 | `host/serial-cli-bridge.js:558-563` | `tail` 的一个附带语义变化没单列申报：会话已关闭 / 未知 / 是 SSH 终端时，现在回 HTTP 404 + 退出码 1，而以前是 200 然后等到超时（退出码 0）。这更像修正（与 `read`/`close` 口径一致），但若有脚本依赖「超时退出 0」的行为会变。 | 在 CLI 文档/DETAIL 里写一句「tail 的 sessionId 不存在即失败」，或在下张卡的 CLI 行为清单里列明。 |
| L4 | N4 / N6 / N7 | `executionScope` 的模块归属、`ssh-tool` 未走 `resolveCallerScope`、终端 id 方法仍以 global 记账 —— 按指示留给下一张卡。我核对 diff 确认本轮没有顺手改它们。 | 保持现状；下张卡一起收。 |

## 三、结论理由

上一份报告的三条阻塞项全部按建议闭环，且都有「先红后绿」的独立证据（`rework-red.log` 三条红 → `rework-green-final.log` 952 绿；`mutation-guard.log` 五段各自红→还原→绿），B1/B2 我还用探针在真实代码路径上复现了修好与仍被挡住的两种结果；本轮改动面只有 24 文件、无新模块、未动 SSH 打开流程、未动 `SERIAL_LOG_ROUTES`/`SERVICE_ERROR_PREFIXES`，`scripts/` 只增加 5 行（2 行注释 + 3 行既有 flag 的查询串透传）、`client.js` 只随构建多出 `host/project-scope` 生成区 26 行且构建可重放。因此判 🟢 通过；L1/L2/L3/L4 作为遗留随下一张卡或 owner 本地文档一并处理，不影响本次合入。
