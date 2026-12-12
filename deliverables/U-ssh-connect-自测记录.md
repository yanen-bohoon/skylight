# 自测记录 · U-32 把「打开 SSH」收进一个连接装配模块

- 分支：`ssh-connect`（未 push、未开 PR）
- 代码提交：`a92b5a4 refactor(ssh): 打开 SSH 收进一个连接装配模块，作用域随解析结果下传`
  （原始提交 `1fa71ea`；已 rebase 到 main `b60eeb9`，详见第八节）
- 新增入口：`host/ssh-connect.js`（L3）→ `SshConnectService.open(request)`

## 一、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 新建 L3 连接装配模块：一条请求进，输出「已解析连接参数 + 作用域 + host key 校验器 + 密钥材料来源」，会话服务只按参数建会话 | 读 `host/ssh-connect.js`：`open()` → `#openResolvedProfile()` / `#openDirect()` 组装 `connection`（host/user/port/hostVerifier/scope/origin/profileId/尺寸/名称）+ 密钥材料（`privateKey` 或 `identityFile`）后**一次**调 `sessionCreator.openSshTerminal` | ✅ | `test/ssh-connect.test.mjs`「profileId 已解析的连接参数带 scope 与 host key 校验器」「会话服务只被调一次」 |
| 2 | 新模块只依赖 L0–L2 与注入的档案服务/密钥服务/校验器/会话创建器；不 import `client-src/` | `importsOf(host/ssh-connect.js)` = `project-scope`(L0) / `ssh-options`(L0) / `session-origin`(L1)；四个依赖全部构造注入 | ✅ | `architecture.test.mjs`「host/ never imports client-src/」通过；`grep import host/ssh-connect.js` |
| 3 | 删除 `profileResolved` | 全仓扫描 `host/ test/ scripts/ client-src/ index.js client.js` | ✅ | 守卫「the session-service loopback flag is gone from the whole repo」通过；`Select-String profileResolved` 0 命中 |
| 4 | 作用域随解析结果一起传下去，会话按解析出的 scope 登记，不再从 `dshSessionId` 二次推导（背景 bug 修复，验收项） | 用真 `SerialLogService` + 一个「会把 dshSessionId 解析成 project-b」的 callerScope resolver，装配层按 project-a 打开 | ✅ | 「会话按解析出的 scope 登记，不再从 dshSessionId 推导」：`listSessions(project-b)` 为空、`listSessions(project-a)` 一条且 `projectKey: 'project-a'`；另有真档案库 + 真会话服务用例断言 `projectKey: 'project-a'`（callerScope 解析器会返回 project-elsewhere） |
| 5 | 直连分支走同一个解析器，不在会话服务里另成一条形状 | `open()` 里四条判定只出现一次：`profileId` → 档案路径，`managedKey` → 首次安装，其余 → `#openDirect`（归一化 + 同一个 `connection` 形状 + 同一个 scope） | ✅ | 「直连走同一个解析器，参数原样交给会话服务且不碰档案服务」：`scope.projectKey === 'project-a'`、档案服务 0 调用 |
| 6 | 首次安装链路与重装链路并入解析器，错误码与顺序保持：先查档案 → 需要装密钥先装 → 再打开 | 假 bootstrap / 假档案服务记录调用顺序；失败路径断言回滚 | ✅ | 「managedKey 首次安装先装密钥再打开，失败时回滚档案与远端密钥」「reinstall 先重装密钥再打开，错误码与顺序不变」（`order === ['repair','open']`） |
| 7 | 防重入：保留 `#openingProfiles` 的等价保护（同一 profile 并发打开要拒绝），并补一条用例 | 假会话创建器在 `beforeOpen` 里挂起，同一 profile 再开一次 | ✅ | 「同一 profile 并发打开被拒绝（相当于原来的防重入保险）」：`ssh/profile-recursion`；被拒请求没进入会话创建；上一次结束后下一次放行 |
| 8 | 驱动面（`host/rpc.js` SSH open、`host/ssh-tool.js` 的 `open`、`host/serial-cli-bridge.js` 的 `ssh-open`、`index.js` 装配）全部只调新模块打开入口 | 读四处调用点；守卫断言 `ssh-tool.js` 里没有 `openTerminal(` / `openSshTerminal(` / `sshProfileService.open`，且必须有 `sshConnect.open(` | ✅ | 守卫「ssh-tool opens sessions only through the assembly module」；`rpc.js` 的 `ssh/terminal/open` 与 CLI 的 `ssh-open` 都只剩 `sshConnect.open(...)` |
| 9 | 识别「profile / managedKey / reinstall / 直连」的判断只在新模块出现一次 | `grep 'managedKey\|reinstall'` 在 `host/` 只命中 `ssh-connect.js`（与 rpc 的入参校验白名单，校验不属于分支判定） | ✅ | `host/serial-service.js` 已无 `managedKey`/`reinstall`/`bootstrapAndOpen`/`openTerminal`/profile 服务引用（守卫「serial-service never references the profile service」） |
| 10 | `serial-service` 只保留「给定已解析参数建会话」，`meta.projectKey` 用解析结果的 scope | `openSshTerminal()` 只做校验 → 归一化 → `createSshTerminalSession` → 登记；`#sshScopeOf()` 优先用请求带的 `scope`，没有就只用显式 `projectKey`，绝不再问 `#callerScope` | ✅ | `host/serial-service.js` diff；`serial-service.test.mjs` 全绿 |
| 11 | 错误语义冻结：`ssh/bootstrap-blocked`、`ssh/profile-recursion`、`ssh/key-missing`、`ssh/key-not-authorized`、`ssh/validation-failed`、`ssh/profile-service-unavailable` 与返回形状原样保留；RPC 路由、`SERVICE_ERROR_PREFIXES`、四个投影不动 | 逐条触发：没有一次性密码、并发重入、缺 keyId、登录被拒、profile 带密码、没装配档案服务 | ✅ | 见第二节异常场景表；`host/operation-result.js`、`host/rpc.js` 的路由表、`client.js` 错误表均未改（`git diff --stat` 无这些文件） |
| 12 | 只搬「打开 SSH」：串口簿记、烧录窗口、归档不碰 | `git diff --stat` 只涉及 SSH 打开链路与驱动装配 | ✅ | `host/serial-service.js` 的串口 `open`、烧录、归档、presence 逻辑零改动（diff 只删了 profile 分支） |
| 13 | 新增 `test/ssh-connect.test.mjs`：直连 / profileId / managedKey 首次安装 / 重装四条路径，假档案服务 + 假会话创建器，断言 scope 登记、错误码不变、不回调会话服务路由 | `node --test --test-isolation=none test/ssh-connect.test.mjs` | ✅ | 10 条全绿；其中「不回调」= 会话创建器只被调 1 次、参数里没有 `managedKey`/回流标志 |
| 14 | 迁移既有测试（ssh-tool / host-rpc / ssh-profile-service 等） | 逐条改断言并跑红→绿 | ✅ | 见第三节清单；`npm test` 961 例全绿 |
| 15 | `architecture.test.mjs` 加三条守卫，各做一次变异证明能红 | 每条守卫临时注入旧形状，跑单条用例 | ✅ | 第四节红-绿证据 3/4/5 条 |
| 16 | 不做 UI / `scripts/` / `client-src` / 新功能；只新增一个模块、一条路 | `git status` 范围检查 | ✅ | 改动文件清单见第三节；无 `client-src/`、`client.js`、`scripts/`、`locale/` |

## 二、异常场景自测

| 场景 | 期望 | 结果 |
|---|---|---|
| `managedKey` 首次安装但没给一次性密码 | `ssh/bootstrap-blocked` + `details.reason = 'password-required'` + `blocked: true` | ✅ |
| 首次安装成功但打开失败 | 原错误码透出，`details.bootstrapRolledBack = true`，远端公钥被清理、刚建档案被删、密钥不残留 | ✅（真档案库用例断言 profile/key 列表为空、目标机 authorized_keys 为空） |
| profile 已存在但连接时带密码（非 reinstall） | `ssh/validation-failed`（profile 连接不接受密码） | ✅ |
| `reinstall` 但没给密码 | `ssh/bootstrap-blocked`（`ssh/profiles/repair` 路由同码，RPC 用例覆盖） | ✅ |
| 档案不存在 / 跨项目打开 | `ssh/profile-not-found` | ✅ |
| 外部密钥档案没有 `identityFile` | `ssh/profile-invalid` | ✅ |
| 托管档案没有 `keyId` | `ssh/key-missing`，档案被标 `key-missing` | ✅ |
| 登录被拒（key 不在 authorized_keys） | `ssh/key-not-authorized`，档案标 `key-missing` + 审计一条 `ssh/key-not-authorized` | ✅ |
| 同一 profile 并发打开 | `ssh/profile-recursion`，被拒请求不建会话 | ✅ |
| 没装配档案服务时的 profile 请求 | `ssh/profile-service-unavailable`；直连不受影响 | ✅ |
| 直连 host/user 非法 | `ssh/validation-failed`（仍由 `host/ssh-options.js` 判，未另写一套） | ✅ |
| 会话打开失败 | registry 里不残留记录（`#registry.remove`） | ✅（既有 `ssh-terminal-service` 用例） |

## 三、涉及文件清单

**新增**
- `host/ssh-connect.js` — L3 连接装配（唯一打开入口）。
- `test/ssh-connect.test.mjs` — 四条路径 + 作用域 + 防重入 + 错误码。
- `deliverables/U-ssh-connect-自测记录.md` — 本文件。

**修改**
- `host/serial-service.js` — 删 profile 路由分支、`setSshProfileService`、`#isProfileSshRequest`；登记改用解析结果的 scope；补 `term` 透传。
- `host/ssh-profile-service.js` — 删 `openTerminal` / `bootstrapAndOpen` / `#hostVerifierFor` / `#openingProfiles` / `sessionService` / `sessionId`；新增 `noteConnected` / `markKeyMissing`。
- `host/rpc.js` — `ssh/terminal/open` 改调 `sshConnect.open`；新增 `sshConnect` 依赖；`profileServiceOf` 只认注入的档案服务。
- `host/ssh-tool.js` — `open` 动作改调 `sshConnect.open`（不再自己判 profileId）；`profiles` 动作只认注入的档案服务；新增 `sshConnect` 依赖。
- `host/serial-cli-bridge.js` — `ssh-open` 改调 `sshConnect.open`，作用域随请求下传；新增 `sshConnect` 依赖。
- `index.js` — 组合根：bootstrap 服务建一次两半共用，装配 `SshConnectService`，四处驱动面接上；删 `service.setSshProfileService`。
- `test/architecture.test.mjs` — 三条结构守卫。
- `test/host-rpc.test.mjs` — 3 条 SSH open 用例改注入 `sshConnect`，转发断言补 `scope`。
- `test/ssh-profile-service.test.mjs` — 10 → 9 条：打开动作迁到装配模块；删两条「会话服务委派/不回流」用例，其中「首次安装用真档案库只建一条 PTY」迁移成装配层用例。
- `test/ssh-tool.test.mjs` — open 用例注入 `sshConnect`，断言补 `scope` 与 `channel`。
- `test/serial-cli-bridge.test.mjs` — `boot()` 注入 `sshConnect`。
- `test/ssh-terminal-rpc.test.mjs` — 假 PTY 端到端接上（直连形状）装配入口。
- `test/operation-result.test.mjs` — `device/` 错误码透传用例改从装配入口抛。
- `test/project-isolation.test.mjs` — 工具 open 用例接装配入口（作用域断言不变）。

**复用（确认未新增重复实现）**
- 校验：仍走 `host/ssh-options.js` 的 `normalizeSshOptions`（两个路径同一个规则）。
- 作用域词汇：`host/project-scope.js` 的 `resolveScope` / `projectKey`，没另造一套。
- 错误形状：`host/operation-result.js` 的 `failure`、`serviceErrorCode`、四个投影未动。

**未动**
- `client-src/`、`client.js`、`scripts/`、`locale/`、`icon.svg`、`package.json`。
- `host/serial-service.js` 的串口簿记 / 烧录窗口 / 归档 / presence；`host/flash-tool.js`；`host/session-tool.js`；两路 WebSocket 流。

## 四、红-绿证据

先写用例、再实现；实现完成后用「临时把旧形状放回去」的方式证明用例真的能红（每条改完立刻还原，最终全绿）。

**1. 作用域 bug（验收项）**
变异：`host/serial-service.js` 的 `#sshScopeOf` 换回旧推导 `resolveScope({ projectKey: this.#projectKeyOf(...), dshSessionId })`
红：
```
✖ ssh-connect: 会话按解析出的 scope 登记，不再从 dshSessionId 推导
  AssertionError: Expected values to be strictly equal:
  + { projectKey: 'project-b', ..., terminal: true, transport: 'ssh' }
  - undefined
```
即：档案按 project-a 查、会话落进 callerScope 推出来的 project-b —— 正是卡片描述的真 bug。

**2. 防重入**
变异：`host/ssh-connect.js` 的 `#guarded` 守卫条件短路
红：
```
✖ ssh-connect: 同一 profile 并发打开被拒绝（相当于原来的防重入保险）
  AssertionError: 并发打开必须被当场拒绝，而不是排队等前一个
  + actual: 'timeout'
  - expected: 'ssh/profile-recursion'
```

**3. 守卫 (a) `serial-service` 不引用档案服务**
变异：在 `SerialLogService` 构造函数里加回 `this.sshProfileService = null;`
红：
```
✖ architecture: serial-service never references the profile service
  + actual: [ 'sshProfileService' ]
  - expected: []
```

**4. 守卫 (b) 回流标志全仓消失**
变异：在 `host/serial-service.js` 的注释里写下那个标志名
红：
```
✖ architecture: the session-service loopback flag is gone from the whole repo
  + actual: [ 'host/serial-service.js' ]
  - expected: []
```

**5. 守卫 (c) `ssh-tool` 只走装配入口**
变异：在工具的 `open` 分支前加一行 `await service.openSshTerminal({})`
红：
```
✖ architecture: ssh-tool opens sessions only through the assembly module
  + actual: [ 'openSshTerminal(' ]
  - expected: []
```

**6. 新用例首版**：`test/ssh-connect.test.mjs` 第一次跑是 3 条红（假会话创建器没调用 host key 校验器、假档案里没有首次安装刚建出的档案、`scope` 未带 `dshSessionId`），补齐假件后 10 条全绿。真正证明这些断言能红的是上面 1/2/3/4/5 条变异——每一条都对应一个真实会回来的旧形状。

## 五、`npm test` 结果

基线（本 worktree，补回未跟踪的开发文档后）：`tests 949 / pass 949 / fail 0`。

提交前最终一次（`npm test`，`node --test --test-isolation=none "test/*.test.mjs"`）：

```
ℹ tests 961
ℹ suites 0
ℹ pass 961
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 107578.6325
```

## 六、未覆盖项 / 遗留问题

1. **开发文档不在这个 worktree 里**：`0428999 chore: keep development docs out of the published repo` 之后 `CONTEXT.md`、`docs/*.md`、`issues/` 都是未跟踪文件，worktree 里一开始没有，而 `manifest.test.mjs`、`architecture.test.mjs` 会读 `docs/ARCHITECTURE.md` 与 `docs/DETAIL.md`。我从主仓原路径把这些未跟踪文件复制进本 worktree（被 `.gitignore` 忽略，**不在提交里**），否则 `npm test` 有 2 条与本次改动无关的红。
2. **`docs/ARCHITECTURE.md` 需要在主仓侧同步**（未跟踪文件，进不了本卡的提交）。我在本 worktree 的本地补件上改了三处，内容如下，请主仓侧照此落盘：
   - L0 行补 `write-data`（item 33 新增的 L0 模块，主仓那份文档也还缺，会让 `architecture: the documented L0 list matches the real core` 红）；
   - L3 行改为 `serial-service` `ssh-profile-service` `ssh-connect`，职责描述加「打开 SSH 的连接装配」；
   - 「已接受的决定 #2」补一句「已按重开条件执行一次（item 32）：只把「打开 SSH」搬进 `ssh-connect`，串口簿记、烧录窗口、终端 I/O、归档仍留在这里」。
3. 档案路径现在把 `maxLines / maxBytes / maxRawBytes / maxRawChunks` 一起传给会话（旧代码在档案分支把这几个上限丢掉了）。这是「两条路径统一形状」的必然结果，没有单独做 UI/压测验证；评审已判定为修 bug，提交说明里也单独列了一节（见第八节「不可观测的形状差异」）。
4. 没有真实 `ssh2` 目标联调：本卡覆盖装配层（假档案服务 + 假会话创建器）与既有假 PTY 端到端；真机行为仍由既有的 `ssh-terminal-real-pty` / 义务验收文档覆盖。
5. 不是本次范围、未碰：`client-src`、`client.js`、`scripts`、`locale`；烧录窗口、归档、presence。item 31（串口作用域收口：`GLOBAL_SCOPE` / `requireScope` / CLI `/stream` 作用域门禁 / wait-online 的 `projectKey`）在本卡 rebase 到 main 后原样保留，未改一行。
6. rebase 已完成：基线从 `8ed5f9f` 换到 `b60eeb9`（item 31 `bf212a3`、item 35 `44725d0`、item 33 `499d7a3`+`b60eeb9`），冲突只在 `index.js`，解法与复核见第八节。

## 七、最终接缝长什么样

### 模块边界

```
host/rpc.js  ssh/terminal/open ─┐
host/ssh-tool.js  open ─────────┼─→ SshConnectService.open(request)   （host/ssh-connect.js，L3）
host/serial-cli-bridge.js ssh-open ─┘        │
                                             │ 1) 判定一次：profileId / managedKey 首次安装 / reinstall / 直连
                                             │ 2) 解析出：host·user·port + scope + host key 校验器 + 密钥材料来源
                                             │ 3) 首次安装顺带回滚，重装先装密钥再打开
                                             ▼
                          SerialLogService.openSshTerminal(已解析参数)
                                             │ 建 SshTerminalSession、按 scope 登记、origin 记账
                                             ▼
                                    SessionRegistry（meta.projectKey = 解析结果里的 scope）
```

- 装配层注入四个东西：档案服务（查档案、repair、连接收尾记账）、密钥服务（`withPrivateKey`）、host key 校验器、会话创建器（`SerialLogService`）。档案服务不再认识会话服务，会话服务不再认识档案服务——**这条回路被物理删掉了**。
- 判定只出现一次：`open()` 里三段（profileId / managedKey / 其余）。`serial-service`、`ssh-tool`、`rpc`、CLI 都不再判断"这是不是 profile 请求"。
- 直连不再是"会话服务的另一个分支"，而是装配层里"不查档案的一条解析路径"，产出的参数形状与档案路径一致（`scope` / `origin` / 尺寸 / 名称 / 上限）。

### `profileResolved` 是怎么消失的

旧接缝：档案服务查完档案后**调回**会话服务去建会话。会话服务一看到 `profileId` 就会再次转进档案服务 → 死循环，于是档案服务在参数上盖一个 `profileResolved: true` 让会话服务"别再路由"。这个标志本身就是"顺序被劈成两半"的证据：档案服务既要解析又要建会话，而会话服务还得认识档案服务。

新接缝：解析器**只解析**，拿到的密钥材料与参数交给会话服务**建**；会话服务不认识档案，也就没有"要不要再路由"这个问题。`profileResolved` 不再需要，删掉之后 `test/architecture.test.mjs` 用一条全仓扫描守卫保证它不会以任何形式回来。

## 八、rebase 到 main（`b60eeb9`）的记录

- 起点 `8ed5f9f`（`serial-scope-funnel`）→ 目标 `b60eeb9`（main），落后三个提交：item 31 `bf212a3`、item 35 `44725d0`、item 33 `499d7a3`+`b60eeb9`。
- `git rebase main` 只有 `index.js` 一处冲突，其余 15 个文件自动合并。解冲突的原则：**保留 main 侧**。
  - 保留 `import { createSshStorage }` 与 `const storage = createSshStorage({ credentials: ctx.credentials })`，SSH 模块继续从 `storage.archives / secrets / profiles / hostKeys / audit / guardFile` 构造；**没有**恢复 `resolveSshDataDirectory`、`dataDir` 直传或 credentials 三选一分支（item 35 刚删掉的重复）。
  - 本卡新增的部分只接在 storage 给出的实例上：`new SshBootstrapService({ keyStore, profileStore, hostKeyVerifier, commandRunner, audit: sshAudit })`、`new SshConnectService({ profileService, keyStore, hostKeyVerifier, bootstrapService, sessionCreator: service })`，以及 rpc / CLI / 工具 / index 的接线。
- 自动合并的一个隐性缺口（解完立刻修）：`host/serial-service.js` 的 import 行被 main 换成 `GLOBAL_SCOPE, requireScope, resolveProjectKey`，而本卡的 `#sshScopeOf()` 仍在用 `resolveScope` —— 已补回 `resolveScope`（否则运行时 `ReferenceError`）。除此之外串口侧没有语义冲突。

逐条复核（rebase 后）：

| 项 | 结果 |
|---|---|
| 串口侧 `GLOBAL_SCOPE` / `requireScope` | ✅ 共享词汇在 `host/project-scope.js`，`serial-service.js` 的 157/172/238/321/330… 全部走它 |
| CLI `GET /stream` 作用域门禁 | ✅ `serial-cli-bridge.js` 的 `handleStream`：按 `dshSessionId` 派生 scope → `findSerialSession({ sessionId, scope })` → 越界 404 `session/not-found` |
| wait-online 的 `projectKey` | ✅ `session-tool.js`：open 带 `projectKey: scope.projectKey`，wait-online 走同一个 `scope` |
| `profileResolved` 仍 0 处 | ✅ `host/ test/ scripts/ client-src/ index.js client.js` 全文扫描 0 命中，守卫 (b) 绿 |
| 四个驱动面仍只走 `SshConnectService.open` | ✅ `rpc.js` / `ssh-tool.js` / `serial-cli-bridge.js` / `index.js` 装配；守卫 (c) 绿 |
| `index.js` 无 `dataDir` / `resolveSshDataDirectory` 回流 | ✅ 0 命中；`git diff main -- index.js` 只有本卡新增的 32 行 |

- 测试：`npm test` → **972 例全绿**（961 + main 侧 item 33 / item 35 带来的 11 例），`duration_ms 94484.8`。
- 提交：rebase 后代码提交 `a92b5a4`；本自测记录的补记随其后一条 `docs(ssh):` 提交。

## 九、不可观测的形状差异（评审补记）

评审（非阻塞 4/5）要求把「不可观测的形状差异」写明白，这里一次列全；除最后一条「档案上限透传」外都不可观测：

| 差异 | 旧 | 新 | 可观测性 |
|---|---|---|---|
| 直连会话的参数多一个 `origin` | 无 | `origin: resolveSessionOrigin(request)` | 不可观测：`normalizeSessionMeta` 先看 `channel`，四个入口都带 channel；无 channel 时按 origin 分支，值与旧路径同源 |
| `ssh-tool` 直连不再展开 `executionSessionMeta` | 展开 `{ channel: 'tool', dshSessionId, projectKey }` | 只带 `channel: 'tool'` + `scope`（scope 里已有 dshSessionId / projectKey） | 不可观测：登记字段由 `scope` 承载，`channel` 仍是 `tool` |
| `rpc` 的 `profileServiceOf` 不再回落 `service.sshProfileService` | `service?.sshProfileService ?? sshProfileService` | 只认注入的 `sshProfileService` | 不可观测：组合根显式注入；`serial-service` 已无该属性（守卫 (a) 正是拦它回来） |
| `serial-service` 在「只有 `dshSessionId`，既无 `scope` 又无 `projectKey`」时 | 经 `#callerScope(dshSessionId)` 推导 | `#sshScopeOf` 返回 `null`，记录里不写项目 | 不可观测：四个入口都带 `scope`，该组合不可达；这是冻结决定 3「不再二次推导」的必然结果 |
| 装配层的 `#requireProfiles` 把两样依赖并成一条不可用错误 | 会话服务里只有 `sshProfileService === null` 一条判断 | `ssh/profile-service-unavailable` 一条，覆盖档案服务与 bootstrap | 不可观测：组合根两样都给；评审建议 1 若要拆细属契约收紧 |
| 档案路径开始透传 `maxLines / maxBytes / maxRawBytes / maxRawChunks` | 静默丢弃 | 与直连同形透传 | **可观测（唯一一条）**：评审判定为修 bug，上限只会收紧缓冲；§六.3 与本提交说明单列 |

评审的非阻塞建议 1/2/3（拆依赖检查、守卫 (c) 补「不许写 `if (profileId)` 路由」、守卫 (a) 补结构性断言）本次未实现：它们属于加固与契约收紧，越过本卡「一个模块、一条路」的范围，留给 owner 决定是否单独开卡。
