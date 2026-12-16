# 评审报告 · item 42 小散项收口 A（错误码族 / 等设备 / 守卫）

- **结论：🟡 有条件通过**（A、B 两件事可放行；C 的「最新会话」守卫改写丢了一档原有覆盖，需修 1 处后复评）
- 评审范围：`e948134`（代码）+ `664dd30`（自测记录补 SHA），基线 main `c8c248c`，分支 `small-items`
  - 改动文件 14 个：`host/operation-result.js`、`host/device-wait.js`（新）、`host/rpc.js`、`host/flash-tool.js`、`host/session-tool.js`、`host/agent-tool.js`、`host/serial-service.js`、`host/serial-open-options.js`、`host/serial-session.js`、`test/architecture.test.mjs`、`test/operation-result.test.mjs`、`test/device-wait.test.mjs`（新）、`docs/ARCHITECTURE.md`、`deliverables/U-small-items-a-自测记录.md`
- 只读评审：未改任何仓内源码；评审开始与结束时 `git status --porcelain` 除本报告外均为空（`.mutbak` 无残留）。为核对守卫强度，只在 `%TEMP%` 建了一个探针脚本（复刻改前/改后两条守卫的判据，跑合成源码），未触碰工作区。
- 实测 `npm test`：**tests 985 / pass 985 / fail 0**，`duration_ms 92339.7082`（本机实跑，与自测记录一致；基线 969 → +16 与「device-wait 10 + operation-result 3 + architecture 3」对得上）。

## 一、阻塞项（必须修复才能通过）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| B1 | `test/architecture.test.mjs:356-362` | 「最新串口会话」守卫改写后，**同一行中间多一跳**的写法从红变绿，原有覆盖被丢掉。跨行确实补上了，但把「只看紧随其后的链」当成了整个链。 | 探针实测（同一段守卫逻辑跑合成源码）：<br>`byKind(SESSION_KINDS.SERIAL, { scope }).filter(Boolean).at(-1)` → 改前 **RED**（`old match[0]` 含 `.at(-1)`）、改后 **green**；<br>`... .sort(cmp).slice(-1)[0]` → 改前 **RED**、改后 **green**。<br>而这正是「取最新会话」最现实的两种写法（排序取尾），比裸 `.at(-1)` 更常见。自测记录 §二 C1 / §四「判据更严」的表述因此不成立。 | 去掉行首锚点，把「调用之后到语句结束」的整条链一起测：`const tail = source.slice(open + args.length + 2).split(';')[0];` 然后 `if (/\.(?:at\|slice)\s*\(\s*-1\s*\)\|\[\s*[^\]]*length\s*-\s*1\s*\]/.test(tail)) offenders.push(...)`。同时把这两条改成 §五 的 **M7**（同行 `.sort(...).slice(-1)`），红证要求「改前红、改后也红」。 |

**复评口径**：只复核这一处守卫改动与新增的 M7 红证，A/B 两件事不重审。

## 二、非阻塞建议（可选优化）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N1 | `test/architecture.test.mjs:467-469` | 族判断只匹配单引号字面量 `startsWith('ssh/')`。建议放宽为允许单双引号与模板串（`startsWith` 后接 `['"&#96;]`），并补 `/^ssh\//.test(code)`、`['ssh/','session/'].some(...)` 两种写法。 | 现在双引号、模板字符串、正则测试三种等价写法全绿，「族判断只有一处」形同只拦一种拼法。 |
| N2 | `test/architecture.test.mjs:485-487` | 等设备守卫只拦「写死码」，拦不住「各自写哪些状态算不在线」（`if (state === 'waiting-device')` 仍是绿的）。 | 与 B 要治的病正是这半句。`docs/ARCHITECTURE.md:185`「各自写『哪些状态算不在线』」因此表述偏强，建议同时加一条「三个入口文件里不得出现 `waiting-device`/`reconnecting`/`flashing` 等状态字面量」的检查，或把该行文档改成「各自写死 `device/*` 的码」。 |
| N3 | `test/architecture.test.mjs:507-525` | 债务名单是**文案串包含**判定：第二份副本只要换个措辞就绿。M6 只证明了「同文可拦」。 | 建议把口径写进测试注释（「本守卫只认同一句文案，改写即脱离名单」），或者再叠一条形状判定（`Number.isInteger(` 与 `baudRate`/`dataBits` 同行出现）。另外 `found`/`declared` 用 `deepEqual` 全等，任何**合法**新增副本都要先改测试才能过——不是挡死，但报错文案只说「销账/长出第二个家」，建议补一句「若属合法新增，请登记进 `KNOWN_OPEN_RULE_COPIES` 并在卡里说明」。 |
| N4 | `host/serial-service.js:434-437` | 本次唯一的行为收紧（`reconnectDelaysMs` 分数→拒绝）**没有一条用例**：`test/serial-open-vocabulary.test.mjs:276-277` 测的是词汇表那份，不是这份副本。 | 建议加一条直接调 `service.open({ path:'COM3', reconnectDelaysMs:[10, 1.5] })` 的用例，断言 `session/validation-failed` + `non-negative integers`。否则「副本与词汇表说同一件事」没有任何钉子。 |
| N5 | `test/device-wait.test.mjs:162-175` | 自称钉住 session-tool 的「歧义」，实际测的是 `waitForOnline` 抛 `device/ambiguous` 的**异常透传**，没有穿过 `DEVICE_WAIT_STATUS.ambiguous` 这一档；自测记录 §二 列的 flash「不支持 `waitForOnline` → `device/timeout`」「`suspended`/`unknown` 直接继续」两条也没有入口级用例。 | 状态表逐档测过（表本身可信），但「同一状态在三处同一结论」只对 online/offline 有入口级证据。补 3 条便宜且值当。 |
| N6 | `deliverables/U-small-items-a-自测记录.md:294-295` | §八 5 只列了 `ssh-terminal-session.js`、`ssh-bootstrap-service.js`，漏了 `host/serial-session.js:105,112,697` 的三处 `startsWith('session/')` / `('port/')`。 | 这三处确属卡外（L2 会话层给自己的失败归类，且 serial-session 反向依赖 L0 无问题），但残留清单写全了才对下一张卡有用。 |
| N7 | `host/device-wait.js:65` | `null`/`undefined` → `online` 是 fail-open：会话一旦「说不清状态」就会被报成在线。 | 卡内冻结，且 `serial_log` 一直这个口径，不改。建议在两个 `online` 消费点（`session-tool.js:270`、`agent-tool.js:189`）留一句「这是累积口径，不是本卡新增判定」，免得下一个人以为它代表真实在线。 |
| N8 | `host/device-wait.js:19-22` 与 `host/serial-session.js:27-29` | 三个 `device/*` 字面量现在有两份（生产者 + 判定表）。 | L2→L0 方向不能反向 import，合不了；建议两处互留一行注释交叉引用，避免码值漂移。 |
| N9 | `host/flash-tool.js:165-168` | `ensureDeviceOnline` 的 `info?.state` 兜底是死路（唯一调用点 `flash-tool.js:546` 恒传 `info: null`）。 | 属既有代码，非本卡引入；下次动这一带时顺手删，避免看起来「还有第二个状态来源」。 |

## 三、检查项核对

| 检查项 | 结果 |
|---|---|
| 契约一致性（错误码 / 文案 / 返回形状 / RPC 路由） | **通过**。逐 hunk 核对：`rpc.js` 四条终端路由（`:746-749` `open`、`:766-769` `input`、`:789-792` `resize`、`:836-840` `archive-now`）只换了码的来源，fallback 仍是 `TERMINAL_*_FAILED` / `'ssh/archive-failed'`，`failure(code, errorMessage(error))` 形状未变；`flash-tool.js:172/180/183/196` 码与文案逐字未变；`session-tool.js:275/290` 未变（含「不支持等待」仍报 `device/offline` 这一既有的不一致，卡内冻结，未顺手改）；`agent-tool.js:283/416/420` 未变。`SERVICE_ERROR_PREFIXES`（`operation-result.js:26`）零改动。路由表、`failure()` 签名、`session/open` 参数名均未动。 |
| 范围合规 | **通过（1 处需备案）**。`client.js`/`client-src/`、`ssh-command-guard.js`、`ssh-connect.js`、`dropped-ledger.js`、`scripts/`、`index.js` 无 diff。唯一越出「只订正措辞」的是 `serial-service.js:436` 把副本校验收紧为 `Number.isInteger`：已申报（记录 §三 2），且四个入口（`rpc.js:725`、`serial-cli-bridge.js:400-420`、`session-tool.js:233-246`、`session-tool.js:341`）全部先过 `parseSerialOpenOptions`（`serial-open-options.js:106` 早已拒绝分数），故判**可接受、不阻塞**。 |
| 无重复实现 | **通过**。A 复用的是既有 `serviceErrorCode`（第三参「窄词表」`c8c248c` 时就存在，本次没造第二个判前缀函数）；B 只有一张状态表一张码表，三入口剩「等多久 + 自己的文案」。 |
| 简洁 / 不过度封装 | **通过**。`device-wait.js` 67 行、零 import、两张冻结表；`suspended`/`unknown` 两档有明确理由（`flashing` 不能等自己、`serial_log` 要等窗口结束），不是为抽象而抽象。 |
| 注释规范 | **通过**。中文注释讲「为什么」（「码不跟着 flash 一起改」`session-tool.js:274`、「存档失败只认 ssh/ 一族」`rpc.js:837`、「不知道不等于离线」`device-wait.js:63-64`），无逐行废话；两处过期 worker 注释已改准（`serial-open-options.js:159-162`、`serial-session.js:697-699`）。 |
| 边界 / 异常 | **基本通过**。0 / 超时 / 歧义三条路径在 flash 与 serial_log 有入口级用例，session-tool 的「等不了」有；缺 N5 指出的三档。 |
| 安全风险 | **通过**。不涉注入 / 越权 / 敏感信息；guard 只改测试，不影响运行时；scope 允许列表未放松（`GLOBAL_SCOPE` 仍是唯一的「全部」写法）。 |

## 四、三问的明确回答

### 1. 三件事是不是各收一处？

- **A 是。** 「码 → 族」只剩 `host/operation-result.js:46` 的 `ERROR_CODE_FAMILIES` 与由它拼出的 `SSH_TERMINAL_CODE_FAMILIES:61`；驱动面的五个调用点（`rpc.js` ×4、`flash-tool.js:190`）全部改走既有 `serviceErrorCode`。全仓仍内联 `startsWith('ssh/')|('session/')` 的只剩卡外三层：`ssh-terminal-session.js`（5 处）、`ssh-bootstrap-service.js`（2 处）、`serial-session.js`（3 处，`session/`+`port/`，属 L2 自己的失败归类），以及 `flash-tool.js:754` 的 `port/ → flash/port-busy`（码改写，非族内原样上报，记录 §八 2 已 declare，且 `ERROR_CODE_FAMILIES.port` 已备好）。**判定：本卡列举的四处内联 + flash 的 `device/` 确已各收一处，无第二个答案。**
- **B 是。** `host/device-wait.js` 只有两张表（`DEVICE_WAIT_CODES:19`、`DEVICE_WAIT_STATUS:39` + 状态表 `41-50`），三入口只剩「等多久」和文案（`session-tool.js:267-292`、`flash-tool.js:165-201`、`agent-tool.js:282-292/376/416-420`）。两套超时**没有**混：`wait-online` 用 `values.timeoutMs`（`session-tool.js:279`，用例 `device-wait.test.mjs:159` 断言 `1000`）、flash 用 `waitForDeviceMs`（`flash-tool.js:188`）、`serial_log` 用 `filters.timeoutMs`（`agent-tool.js:316`），`device-wait.js` 里**没有任何超时概念**。
- **C 是「大部分是」。** 注册表守卫确实换成了允许列表，且和 `host/session-registry.js` 的真实接口一一对上（7 个查找 `get/ofKind/session/sessionOfKind/entries/byKind/active` + 4 个改写 `add/remove/clear/uniqueId`），未登记方法直接红；「最新串口会话」跨行也补上了。**但同行中间多一跳的写法从红变绿（B1）**，所以「这三条守卫更硬」只能对注册表和跨行两条成立。

### 2. 三处行为变化哪条可能被用户看见？

- **三条在真实用户路径上都不可达；若要挑出唯一「原则上可能」的，是第 2 条（`serial-service.open()` 的 `reconnectDelaysMs` 收紧为整数）**——它是收紧（fail-closed），一旦有别的东西绕过四个入口直接调 `service.open()`，`[10, 1.5]` 会从「打开成功」变成 `session/validation-failed`。实查四个 `service.open` 调用点（`rpc.js:725`、`serial-cli-bridge.js:420`、`session-tool.js:240`、`session-tool.js:341`）**全部**先过词汇表，而词汇表 `serial-open-options.js:106` 早就拒绝分数，故当前用户不可见。它落在卡内（C2 要求订正这句），只是「订正措辞」顺带收紧了校验，需备案。
- 第 1 条（不报 `state` 的会话判为已在线）与第 3 条（`getState()` 返回 `undefined` 算 online）都要求会话「没有 `getState`」或「实现了却返回 `undefined`」；真实 `SerialSession` 与全部测试替身都返回具体状态。**方向恰好相反：这两条是 fail-open（可能把「说不清状态」报成在线），第 2 条是 fail-closed。** 结论：没有一条会改变当前用户的可见行为；最该记在案的是第 1 条的语义方向（N7），最该防的是将来的直接调用者（N4）。
- 另核：`agent-tool.js:189` 的 `online` 投影本次也顺手统一了口径（`null`→online 本来就有，`undefined`→online 是新增的第三种情形），与记录 §三 3 描述一致，无额外偏差。

### 3. 守卫是否真的更硬？

| 守卫 | 判定 | 证据 |
|---|---|---|
| 注册表查找（允许列表） | **真更硬** | 探针：`const r = this.#registry`、`foo(this.#registry)`、`(this.#registry).get(...)`、`this.#registry['get'](...)`、漏 scope → **六种写法全红（改前的禁用列表也红，这一档是「没退步」）**；真正的增量是 `this.#registry.visibleSessions({scope})` → 改前 **绿**、改后 **红**（未登记方法不再自动继承「不用 scope」，这正是允许列表买到的能力）。字段声明与构造赋值不误伤（探针验证）。 |
| 最新串口会话 | **一涨一跌，必须补** | 跨行 `.at(-1)`：改前 **绿** → 改后 **红**（自测记录 §五 M2 的申报属实，探针复现）；**但**同行 `.filter(...).at(-1)` / `.sort(...).slice(-1)`：改前 **红** → 改后 **绿**（B1）。 |
| 错误码族 | 新增覆盖，但偏弱（N1） | 只拦单引号 `startsWith('ssh/'|'session/'|'device/')`，且只扫 `rpc.js` + `flash-tool.js`。 |
| 等设备 | 新增覆盖，但只到「码」这一层（N2） | 三个入口里写死 `device/*` 会红；写死状态字符串仍绿。 |
| 打开规则债务名单 | 双向生效，但只认同文（N3） | 新副本红、销一份也要红；M6 只证明同文可拦。 |

## 五、复评要求

1. 修 **B1**（`test/architecture.test.mjs:356-362` 改为「整条链一起测」），并补 **M7 红证**：同行 `byKind(SESSION_KINDS.SERIAL, { scope }).sort(...).slice(-1)[0]` 在改后守卫下必须是红的。
2. 复评只跑三件事：`node --test --test-isolation=none test/architecture.test.mjs`（当前实测 21/21 全绿；修 B1 后仍应是 21/21——B1 是改判据不是加用例）+ 上述 M7 变异，以及全量 `npm test`（应仍 985 全绿；若加了 N4/N5 的场景，条数相应增加即可，不许有既有用例被改）。注意 `--test-isolation=none` 不能省，否则在受限 shell 里 `node --test` 会因为 spawn 被拒而报 `EPERM`。
3. 非阻塞项（N1–N9）**不进入复评阻塞清单**，可并入下一张卡；建议至少把 N4（`reconnectDelaysMs` 收紧的用例）与 N2（文档表述）在下一张卡里做掉——前者是本卡唯一的行为变化且零覆盖，后者是文档比守卫说得多。
4. 复评通过条件：B1 修好 + M7 红证 + 契约（码值 / 文案 / 返回形状 / 路由）仍零改动 + 未碰 `client` / `ssh-connect` / `dropped-ledger` / `command-guard`。

## 六、附：复核方式与实测记录

- `npm test`：`node --test --test-isolation=none "test/*.test.mjs"`，本机 `tests 985 / pass 985 / fail 0 / duration_ms 92339.7`。
- 守卫强度探针（唯一在仓外做的事）：`%TEMP%\guard-probe.mjs`，把改前判据（`#registry(?!\s*=[^=])(?!\.[A-Za-z]+\()` + 单行 `byKind(...)[^\n]*`）与改后判据同时作用在 13 段合成源码上，逐条打印红/绿。B1 的结论即来自该对照（旧红/新绿），跨行一条为旧绿/新红。
- 契约核对方式：`git diff c8c248c e948134 -- host/ docs/` 逐 hunk 读，未抽样。

---

# 复评（`7b1ec15` + `645d762`，diff 区间 `664dd30..7b1ec15`）

- **复评结论：🟢 通过**（首轮唯一阻塞 **B1 已闭环**，阻塞项 1 → 0；A、B 两件事本轮未再动，维持首轮「各收一处」的判定）
- 复评范围：`git diff --stat 664dd30 7b1ec15` = 5 文件（`host/serial-service.js`、`test/architecture.test.mjs`、`test/serial-service.test.mjs`、`docs/ARCHITECTURE.md`、自测记录）；`645d762` 只有 1 行 SHA 回填。按协调者要求只核差异与 B1，**未重审 A/B**。
- 只读：未改任何仓内文件（`git status --porcelain` 除本报告外为空）。注入测试的办法是把 `host/serial-service.js` 的读取结果在**内存里**追加一行变异（临时 loader 覆盖 `fs.readFileSync`），跑的是**真实**的 `test/architecture.test.mjs`，仓内零改动。

## 一、B1 是否真闭环

修法读码：新增 `statementEnd(source, from)`（`test/architecture.test.mjs:311`，配平 `()`/`[]`/`{}` 与字符串，返回本语句的 `;` 或外层闭合），`test/architecture.test.mjs:391-392` 用它把「调用结束后 → 语句结尾」整段交给 `/\.(?:at|slice)\(\s*-1\s*\)|length\s*-\s*1/`，行首锚点与 200 字符定长截断都已去掉。判据方向对，实现与注释一致。

**端到端实测**（真实守卫 + 内存注入，每条单独跑一遍 `node --import <loader> --test --test-isolation=none test/architecture.test.mjs`）：

| 注入到 `host/serial-service.js` 的写法 | 本轮实测 | 首轮守卫（`e948134`） | 改前守卫（`c8c248c`） |
|---|---|---|---|
| 无变异（基线，「恢复绿」） | **21/21 绿** | — | — |
| M7a `byKind(SESSION_KINDS.SERIAL, { scope: GLOBAL_SCOPE }).filter(Boolean).at(-1)` | **红**（`latest serial session outside findSerialSession`） | 绿（漏） | 红 |
| M7b `byKind(...).sort(cmp).slice(-1)[0]` | **红**（同上） | 绿（漏） | 红 |
| 跨行 `byKind(...)\n  .at(-1)`（M2 不回退） | **红** | 红 | 绿 |
| 三元 `ok ? byKind(...).at(-1) : null` | 红（探针） | 红 | 红 |
| `byKind(...)?.at(-1)` | 红（探针） | 绿 | 红 |
| 跨行 + 具名参数换行（`byKind(\n SESSION_KINDS.SERIAL,\n { scope },\n).at(-1)`） | 红 | 红 | 绿 |

**判定：我上轮指出的两个「同行中间多一跳」写法现在真的是红，M7a/M7b 红证与自测记录 §五 的描述逐字对得上（不是纸面红证）；跨行那一档没有退回绿。**「修前绿 → 修后红 → 恢复绿」三段我都在真实守卫上复现了。

## 二、残留（都不阻塞，列清以免把「闭环」读成「全能」）

| # | 形状 | 实测 | 说明 / 建议 |
|---|---|---|---|
| R1 | `(byKind(...)).at(-1)`（调用被外层括号包住） | **绿** | 相对**基线**是唯一没补回来的一档：`c8c248c` 的单行判据是红。`statementEnd` 从调用结束后的第一个 `)` 就返回，把外层括号当成了语句边界。建议：取 `statementEnd` 前先跳过连续的 `\s*\)`，或从调用所在语句起点开判。形状生造，故判非阻塞；但若把「不许比 `c8c248c` 退步」当硬标准，这是唯一一条。 |
| R2 | 拆成两条语句：`const list = byKind(...); const latest = list.at(-1);` | **绿**（三代守卫都绿，除非两条写在同一行——那时只有 `c8c248c` 偶然红） | 属自测记录明说的「本条语句」边界。要覆盖得另加判据（例如限制 `byKind(SESSION_KINDS.SERIAL` 的返回值不得流向 `at`/`slice`/`[...length-1]`），当前实现与文档说法一致，不阻塞。 |
| R3 | `.at (-1)`（括号前有空格） | **绿** | 相对 `c8c248c` 不退步，但相对首轮 `e948134` 退了一步（首轮有 `\s*`）。把 `\.(?:at\|slice)\(` 改回 `\.(?:at\|slice)\s*\(` 是一个字符的事。 |
| R4 | 误伤面变宽：`length - 1` 成了裸判据 | **红**（实测 `byKind(...).map((s) => s.lines[s.lines.length - 1])` 被判为「取最新会话」） | 同一行时 `c8c248c` 也会红，所以不是新病；但「整条语句」让它跨行、跨花括号也红，会挡住**合法**的「枚举串口会话时顺带读别的数组尾部」。建议收窄成 `\[[^\]]*length\s*-\s*1\s*\]`（即 `c8c248c` 那种带方括号的形状）。 |
| R5 | 债务名单与新的逐字文案 | 守卫绿 | `host/serial-service.js:438,441` 现在与词汇表**逐字相同**（我按字符比对：两句都 `True`），但 `KNOWN_OPEN_RULE_COPIES['host/serial-service.js']` 只登记了 `presencePolicy…` 与 `session/open requires a non-empty path` 两条，这两句没登记 → 「还剩几份不能只靠人记」在这条规则上仍靠人记。把两句加进名单即可（加了仍绿）。 |

## 三、顺手三条：是否越界 / 有没有动契约

| 项 | 判定 | 依据 |
|---|---|---|
| N1 族守卫认三种引号（`test/architecture.test.mjs:499`） | **通过，仅测试** | 实测：`startsWith("session/")` → 红、`` startsWith(`device/`) `` → 红、`startsWith( 'ssh/' )`（带空格）→ 也红。仍绿的只有「引号不配对」「变量前缀」「`/^ssh\//.test`」「`indexOf`」——而这四条已写进守卫注释（`:491`）与 `docs/ARCHITECTURE.md:184`，是**说清楚了的不覆盖**，不是漏。 |
| N2 等设备守卫注释 + 文档措辞 | **通过，仅注释/文档** | `docs/ARCHITECTURE.md:185` 由「各自写『哪些状态算不在线』」改成「三个入口各自写死 `device/*` 的码」，并注明入口里残留的状态字面量不在守卫范围——与首轮 N2 给出的两种收法之一一致，且没有扩大检查范围（协调者明确不要求）。 |
| N4 `reconnectDelaysMs` 收紧补用例（`test/serial-service.test.mjs:930`） | **通过（带一处备案）** | 四种非法输入（`[10,1.5]` / `[10,'20']` / `[10,-1]` / `[]`）+ 一种合法输入；期望值取 `parseSerialOpenOptions(...).message` 而**不手抄**，比我建议的写法更强（词汇表改文案时用例自动跟随）。带来的生产改动是 `host/serial-service.js:438,441` 把一条消息拆成两句、与词汇表逐字相同：**码仍是 `session/validation-failed`、接受集与 `e948134` 完全相同、RPC/路由/返回形状零改动**，且四个入口仍先过词汇表（`rpc.js:725`、`serial-cli-bridge.js:400-420`、`session-tool.js:233-246`、`session-tool.js:341`），只有直调 `service.open()` 才看得见 → 属协调者指定的范围，判**可接受**。 |

越界检查：`git diff 664dd30 7b1ec15` 未碰 `client` / `client-src` / `ssh-connect` / `dropped-ledger` / `command-guard` / `rpc` 路由 / 任何码值 / `device-wait.js` / `operation-result.js`；`645d762` 只回填 SHA 一行。

## 四、实测

- `npm test`：**tests 986 / pass 986 / fail 0**，`duration_ms 93203.4`（本次 `test/dropped-ledger.test.mjs` 的已知抖动**没有**出现；本机无并发负载）。986 = 首轮 985 + N4 的 1 条，与自测记录一致。
- 单独跑：`node --test --test-isolation=none test/architecture.test.mjs` → **21/21**（B1 改的是判据不是用例，条数不变），基线无变异时复现「恢复绿」。
- 注入/红证方法：`%TEMP%\guard-patch.mjs`（覆盖 `node:fs` 的 `readFileSync`，只对目标文件追加一行变异，再 `syncBuiltinESMExports()`），跑真实测试文件；`%TEMP%\guard-probe2.mjs` 做三代判据对照（16 种写法 × 3 代）。仓内文件一个字节未改。

## 五、复评后的清单

- 阻塞项：**1 → 0**。B1 已闭环，A/B 维持通过。
- 剩余（全部非阻塞，可并入下一张卡）：本轮 R1–R5；首轮 N3、N5、N6、N7、N8、N9（自测记录 §九「未做」已逐条列出，与我首轮的清单对得上）。
- 若下一张卡继续收守卫，性价比顺序：R5（一句登记）→ R1（跳过外层 `)`）→ R4（收窄 `length - 1`）→ R3（补回 `\s*`）→ R2（跨语句，需新判据）。
