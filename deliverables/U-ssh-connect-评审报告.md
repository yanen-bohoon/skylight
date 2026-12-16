# 评审报告 · U-32 / item 32 打开 SSH 的连接装配（commit `1fa71ea` + `b284a3b`）

- 评审员：严过关（代码评审）
- 待评审分支：`ssh-connect`（工作区 `C:\Users\Administrator\orca\workspaces\dsh-io-workbench\ssh-connect`）
- 评审对象：`1fa71ea refactor(ssh): 打开 SSH 收进一个连接装配模块，作用域随解析结果下传`（16 文件）、`b284a3b docs(ssh): 补自测记录`
- 基线：`serial-scope-funnel`（`8ed5f9f`）
- 结论：**🟢 通过**（0 条阻塞项）
- 评审方式：只读；逐文件读 `git diff 8ed5f9f..b284a3b`、在 HEAD 工作树跑 `npm test`、按必查清单核对。未改代码、未 push、未开 PR。

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| — | — | 无 | — | — |

不存在偏离八条冻结决定的问题，也不存在可观测的未申报行为回归（见第四节）。

## 二、非阻塞建议（可选优化，不影响通过）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| 1 | `host/ssh-connect.js:138-142`（`#requireProfiles`） | profile 请求只在 `reinstall`/首次安装时真需要 bootstrap，`profileId` 普通打开的路径不应因 `bootstrapService === null` 报 `ssh/profile-service-unavailable`；把两条依赖分开检查（或者给 bootstrap 一个与生产一致的默认）。 | 当前语义把「档案服务缺失」和「重装服务缺失」合并成同一条不可用错误；生产组合根两样都给，所以只是契约收紧，不构成回归。 |
| 2 | `test/architecture.test.mjs:337-345`（守卫 (c)） | 该守卫只禁止 `openTerminal(`/`openSshTerminal(`/`sshProfileService.open`，不能拦住「又在 ssh-tool 里写 `if (values.profileId)`」。建议补一条断言：`open` 分支里不出现以 profileId 为条件的路由（如 `/if\s*\([^)]*profileId/u`），或断言该文件只有 `sshConnect.open(` 一处打开。 | 卡片要求 (c)「ssh-tool 不再自己判 profileId」，现在守住的是「没有第二个打开入口」；标题准确，但覆盖弱于文字要求。当前代码确实没有该分支（已逐行核对），守卫只是差一档。 |
| 3 | `test/architecture.test.mjs:312-319`（守卫 (a)） | 文本黑名单只能拦住同名复用；把档案服务换个名字注入（例如构造参数 `profiles`）不会红。可加结构性断言：`serial-service` 的 import 面 / 构造函数选项里不出现 profile 语义名。 | 与自测记录第四节的变异 (a) 证明力一致，属于加固而非缺陷。 |
| 4 | `host/serial-service.js:240-250`（`#sshScopeOf`） | 既没有 `scope` 也没有 `projectKey`、只有 `dshSessionId` 时，现在返回 `null`（登记为默认项目）；旧写法会经 `#callerScope` 推导。生产四个入口都会带 `scope`，所以不可达，但这是一个隐藏的行为变化，值得在注释/自测里点明。 | 冻结决定 3 的方向正确（不再从 dshSessionId 二次推导）；只是提示后人不要新增「只给 dshSessionId」的调用。 |
| 5 | 提交说明与 `deliverables/U-ssh-connect-自测记录.md:152` | 档案分支开始透传 `maxLines/maxBytes/maxRawBytes/maxRawChunks` 这件事只写在自测记录第六节，提交说明没提。 | 它是我判定为「修 bug」的行为变化（见第四节），但它是本次唯一有用户可见面的变化，PR/提交说明应当带上，避免被当成夹带。 |

## 三、检查项核对（必查清单 10 项 + 八条冻结决定）

| # | 检查项 | 结果 | 证据 / 位置 |
|---|---|---|---|
| 1 | 接缝单向：`serial-service` 不再持有/引用档案服务 | ✅ | `host/serial-service.js` 无 `sshProfileService`、无 `setSshProfileService`、无 `ssh-profile*` import；守卫 (a) 绿。反向：`ssh-profile-service.js` 删除 `#sessionService`、`sessionService` 构造参数、`openTerminal`/`bootstrapAndOpen`，只剩 `noteConnected`/`markKeyMissing` 两条记账。新模块 `host/ssh-connect.js` 只 import L0/L1（`project-scope`/`ssh-options`/`session-origin`），依赖全注入。 |
| 2 | 回环消失：`profileResolved` 全仓 0 处（代码域） | ✅ | `git grep profileResolved` 在 `host/`/`test/`/`scripts/`/`client-src/`/`index.js`/`client.js` 0 命中；仅交付文档在叙述它。守卫 (b) 扫 host+test+scripts+clientSrc 文件并绿。并发同 profile：`test/ssh-connect.test.mjs:337-378` 断言当场 `ssh/profile-recursion` 且只建一条会话，重入结束再放行。首次安装/reinstall 顺序与回滚：`host/ssh-connect.js:160-230` 对照旧 `serial-service.js`+`ssh-profile-service.js`，顺序与 `details.bootstrapRolledBack` 一致。 |
| 3 | 作用域随解析结果下传，会话按解析 scope 登记 | ✅ | `ssh-connect.js:112-136` 解析一次 `scope`，`233-248` 把它放进连接参数；`serial-service.js:240-250` 优先用带下来的 scope、`699` 用 `scope.projectKey` 登记，不再问 `#callerScope`。四条路径用例：直连 `ssh-connect.test.mjs:146`；profileId `:174`；managedKey `:236`；reinstall `:294`。作用域真值用例：`ssh-connect.test.mjs:380-404`（真 `SerialLogService` + callerScope 返回 project-b，断言登记 project-a/dsh-1）、`ssh-profile-service.test.mjs:442-510`（真档案库 + callerScope 返回 `project-elsewhere`，断言 `listSessions` 里仍是 project-a）。变异证据与代码形状一致：把 `#sshScopeOf` 换回旧推导时这些用例必红（请求里不再带顶层 projectKey，旧分支会走 callerScope）。 |
| 4 | 驱动面只调装配入口；RPC 路由与响应形状不变 | ✅ | `rpc.js:922-936`、`ssh-tool.js:870-893`、`serial-cli-bridge.js:417-436`、`index.js:96-147/186` 全部只 `sshConnect.open(...)`；`rpc` 路由表与 `sessionInfo` 包装未改。`ssh-tool` 已无 `if (profileId)` 分支（逐行：只有参数透传 `:881/:888`）。守卫 (c) 绿。 |
| 5 | 错误语义：六个 `ssh/` 码原样、失败路径逐条 | ✅ | 码仍在原位置：`ssh/bootstrap-blocked`（`ssh-connect.js:190`、bootstrap service）、`ssh/profile-recursion`（`:150`）、`ssh/key-missing`（`:254`）、`ssh/key-not-authorized`（会话/`:273` 记账）、`ssh/validation-failed`（`:114/:165`）、`ssh/profile-service-unavailable`（`:140`）。没有合并或换码：key-missing 与 key-not-authorized 分别抛出，只在 catch 里记账；`profile-not-found`/`profile-invalid` 也保持原码。`operation-result.js`、`SERVICE_ERROR_PREFIXES`、四个投影均不在 diff 内。 |
| 6 | 行为变化：档案路径开始透传上限 | ✅ 判定为「修 bug」，非回归 | 旧 `ssh-profile-service.#openTerminal` 的 `sessionOptions` 只挑 host/user/port/verifier/cols/rows/term/name/connectTimeout，`max*` 确实在档案路径被丢弃；RPC 校验早已接受这四个字段（`rpc.js:377-381`）。新 `ssh-connect.js:50-61` 统一透传，与直连同形，符合冻结决定 1/5。上限只会收紧缓冲，没有放宽语义。自测记录 §六.3 已申报，提交说明未写（建议 5）。其它差异经核对均不可观测：直连会话现在多带一个 `origin`（被 `normalizeSessionMeta` 的 channel 分支覆盖）、`ssh-tool` 直连不再展开 `executionSessionMeta`（由 `scope` 承载）、`ssh-profile-service` 丢掉构造期 `sessionId`（index 从未传）。 |
| 7 | 守卫质量与三条变异 | ✅（有 1 条建议） | (a)(b)(c) 各是真实现的旧形状：(a) 在 `SerialLogService` 构造里加回 `sshProfileService` 会红；(b) 把标志名写进 host 注释会红；(c) 在工具里补 `openSshTerminal(` 会红——均与自测记录的输出一致。读法上我未复跑变异（只读评审不修改工作树），但守卫是确定性全文匹配，红/绿可推定，且 (a)(b)(c) 在本次实测输出里全绿。建议见非阻塞 2/3。 |
| 8 | 测试账目 961 | ✅ | 实测 961 / pass 961 / fail 0（97.7s）。账目：新增 `ssh-connect.test.mjs` 10 条 + 结构守卫 3 条 −（`ssh-profile-service.test.mjs` 10→9 即 1 条迁移合并）= +12；949+12=961，与结果一致。新用例用假档案服务/假会话创建器与真 `SerialLogService` 断言接口参数（`opened[0]`、`listSessions`），没有镜像实现内部解析。 |
| 9 | 范围合规 | ✅ | `git diff --name-only 8ed5f9f b284a3b` 只有 16 个代码/测试文件 + 自测记录；无 `client-src/`、`client.js`、`scripts/`、`locale/`；无夹带重构（`serial-service` 的改动只删 profile 分支、加 `term` 透传与新的 `#sshScopeOf`）。工作树只有本报告为新增未跟踪文件（`docs/*.md` 为被忽略的补件）。 |
| 10 | 自己跑 `npm test` | ✅ | 961 pass / 0 fail，`duration_ms 97664.8`。 |

### 八条冻结决定逐条

| 决定 | 结果 |
|---|---|
| 1. 新建 L3 连接装配模块，输入请求/输出参数+作用域+host key 校验器+密钥材料来源 | ✅ `host/ssh-connect.js` 346 行，`connection` 形状见 `:239-248`，托管密钥在 `withPrivateKey` 回调内交给会话，外部密钥走 `identityFile` |
| 2. 删除 `profileResolved` | ✅ 代码域 0 处；守卫 (b) 固化 |
| 3. 作用域随解析结果下传，会话按 scope 登记 | ✅ 见检查项 3；旧行为（cwd/dshSessionId 二次推导）已不存在 |
| 4. 直连分支走同一个解析器 | ✅ `:295-304` 不查档案，但校验/作用域/形状与档案路径一致 |
| 5. 只搬「打开 SSH」，串口簿记/烧录/归档不碰 | ✅ `serial-service` diff 只动 SSH 打开段；串口、归档、烧录测试全绿 |
| 6. 三条结构守卫 + 变异 | ✅ 守卫全绿且自测记录给红输出；见非阻塞 2/3 的加固建议 |
| 7. 错误码冻结、RPC 路由/SERVICE_ERROR_PREFIXES/四个投影不动 | ✅ 六个码仍在；上述三处不在 diff |
| 8. 不做 UI/scripts、不加功能，只新增一个模块 | ✅ 新增仅 `host/ssh-connect.js`（测试与自测记录不算功能）；无 UI/scripts 改动 |

## 四、两个明确回答

1. **有没有偏离八条冻结决定？**
   没有。逐条核对见上表；唯一需要交接的是 `docs/ARCHITECTURE.md` 的 L3 那一行要补 `ssh-connect`（该文件在本 worktree 是被忽略的补件，进不了提交；自测记录 §六.2 已如实申报，属主仓侧后续动作，不是本次代码缺陷）。

2. **有没有未申报的行为变化？**
   有 1 条已被开发申报、1 条只有理论可达：
   - 已申报（自测记录 §六.3）：**档案分支开始透传 `maxLines/maxBytes/maxRawBytes/maxRawChunks`**。我判定是**修 bug**而非回归：旧档案路径把这四个调用方已声明、且 RPC 已校验的上限静默丢掉，两条路径形状不一致；修完后两条路径同形，上限只会收紧。提交说明未提，建议补进 PR/提交说明（非阻塞 5）。
   - 未被点名但不改变生产行为：`serial-service` 在「只有 dshSessionId、既无 scope 又无 projectKey」时不再经 callerScope 推导，登记为默认项目（`host/serial-service.js:240-250`）。四个入口都带 scope，因此不可达；作为冻结决定 3 的必然结果，建议在注释里点明（非阻塞 4）。
   - 纯形状差异、不可观测：直连会话多带 `origin`、`ssh-tool` 不再展开 execution meta、`rpc` 的 `profileServiceOf` 不再从 `service.sshProfileService` 回落（`index.js` 显式注入）。均已在上面列出，不构成回归。

## 五、复评要求

- 本次为 🟢 通过，无需复评；非阻塞建议 1-3 若在后续小提交里收，按增量复审即可（只看 `host/ssh-connect.js`、`test/architecture.test.mjs` 与 `test/ssh-connect.test.mjs` 的对应断言）。
- 合入前请确认 `docs/ARCHITECTURE.md` 的 L3 行（`ssh-profile-service` 旁）补上 `ssh-connect`，语法与现表一致；该文件是主仓侧的未跟踪开发文档，本分支无法提交。
- 若后续把「档案上限透传」写进提交说明/PR，不必重新提测，`npm test` 与本次一致即可。

## 六、复核动作记录

- 阅读：`host/ssh-connect.js`、`host/ssh-profile-service.js`（旧新对照）、`host/serial-service.js`、`host/rpc.js`、`host/ssh-tool.js`、`host/serial-cli-bridge.js`、`index.js`、`test/architecture.test.mjs`、`test/ssh-connect.test.mjs`、`test/ssh-profile-service.test.mjs`、`test/project-isolation.test.mjs`、迁移的其余测试。
- 命令：`git show --stat`/`git diff`、`git grep`、`npm test`（实测 961 pass）。
- 只读约束：未做代码修改、未复跑变异注入；变异结论按守卫代码（确定性全文匹配）与自测记录的输出核对。
