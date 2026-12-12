# 评审报告 · U-cli-mcp-gaps（item 47）：ssh-exec / open 打开参数 / read 稳定游标

- 评审人：严过关（代码评审）
- 对象：分支 `cli-gaps`，待评 `f8206a3`（基线 `0331efc`）
- 对齐参照：`mcp-server` 分支 `scripts/mcp-host-adapter.mjs`、`test/mcp-fake-cli.mjs`（另对照当前 `main` = `b8ebce2`）
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-gaps`
- 方式：**只读评审**。未改代码、未提交、未 push；未执行 `git worktree prune/remove`、未执行 `git clean`。除本报告（未跟踪文件）外工作区无改动。
- 本报告路径：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-gaps/deliverables/U-cli-mcp-gaps-评审报告.md`

---

## 一、结论：🟡 有条件通过

**阻塞项 1 个**（P0-2：`stdout` 在 shell-integration 完成模式下会带上整屏残留，契约违约），**合并前置必改 1 项**（P0-1：rebase 到当前 main 后 `ssh-exec` 的会话取用必须改成 `{ scope }`，否则该动作在合并后 100% 不可用），**建议修 5 项**（P1-1…P1-5），**记录项 5 项**（P2-1…P2-5）。

三处缺口本身都补上了，值得肯定：

- `ssh-exec` 复用 `host/terminal-wait.js` 的 `execCommand`，**没有**把租约 / 守卫 / 标记协议复制到桥与 CLI，架构约束守住了；
- 命令守卫真实覆盖 `ssh-exec`（走 `session.write` 的 `source:'agent'` 同一个检查点），CLI 侧绕不过去；
- `open` 三个参数确实逐字段到达 `service.open`，不给仍是 `undefined`（8-N-1 不变），且有测试证明；
- `read` 游标语义清楚，跨窗口续读用例是真的（真 CLI 子进程 + 真桥）；
- `npm test` 全绿：**946 / 946 / 0**。

不给 🟢 的原因是「有条件」而不是「方向不对」：P0-2 是本次新引入的 stdout 语义缺陷（远端 shell 一旦发 OSC 133/633 就会出现，本机的探针已经复现），必须修或明确降级声明；P0-1 是合并时一定会踩的坑（不是本基线缺陷，但必须在 rebase 中改）；其余是文档与入参裁决的收口。给 🔴 也没有道理——没有安全绕过、没有契约错位、没有复制实现。

---

## 二、必核项逐条核对（对应任务第 1–10 项）

| # | 必核项 | 判定 | 关键证据 |
|---|---|---|---|
| 1 | 契约对齐（argv / JSON / 错误码族） | ✅ 通过 | 见 §2.1 |
| 2 | 安全：命令守卫是否覆盖 ssh-exec、有无注入面 | ✅ 通过（0 阻塞） | 见 §2.2 |
| 3 | ssh-exec 是否复用 execCommand、错误映射、`ok:true`+`exitCode≠0` | ✅ 通过（有 1 条实现瑕疵 P0-2） | 见 §2.3 |
| 4 | open 三参数透传与 8-N-1 默认 | ✅ 通过（旧基线缺值域裁决，rebase 后由 main 收口） | 见 §2.4 |
| 5 | read 游标语义与跨窗口续读 | ✅ 通过（越界口径与适配层不一致，P1-3） | 见 §2.5 |
| 6 | 测试质量（真子进程、场景覆盖） | ✅ 通过（11 条 / 10 条真起 CLI） | 见 §2.6 |
| 7 | 分层与范围、README 合理性 | ✅ 范围干净；README 有 3 处不准（P1-5） | 见 §2.7 |
| 8 | 卫生事实（基线、docs、ARCHITECTURE.md、rebase） | ✅ 如实，未发现越界 | 见 §2.8 与 §四 |
| 9 | 自跑 `npm test` | ✅ **946 / pass 946 / fail 0**，`duration_ms ≈ 100131` | 见 §2.9 |
| 10 | 遗留：适配层 8-N-1 警告已成假话 | ✅ 确认，属 `mcp-server` 卡必须摘掉的项 | 见 §2.10 |

### 2.1 契约对齐

- argv：适配层 `execSsh` 调的是 `call(['ssh-exec', '--session', sessionId, '--command', command, ...optionalFlags({'--timeout': commandTimeoutMs})])`；本分支 `scripts/serial-cli.mjs:690-700` 收的正是 `--session/--command/--timeout`，另带 `--dsh-session`（适配层不传，属可选透传，不影响）。
- JSON：适配层只读 `result.data.stdout / stderr / exitCode`；桥返回 `{ok, action, sessionId, stdout, stderr, exitCode, completion}`（`host/serial-cli-bridge.js:566-575`），多出的 `sessionId/completion` 是 additive，适配层忽略。
- 退出码：`ok:true` → 0，否则 1（`scripts/serial-cli.mjs:698-699`），与既有动作一致。
- 错误码族：`cli/validation-failed`、`session/not-found`、`ssh/exec-timeout`、`ssh/disconnected`、`terminal/busy`、`ssh/screen-unavailable`、`ssh/write-failed`、`cli/failed` 全部落在 `host/operation-result.js:24-32` 的 `session/ port/ device/ ssh/ terminal/ flash/ tool/` 族里，外加桥自己的 `cli/` 族；`cli/validation-failed` 在基线 `0331efc` 的 `ssh-write` 上就已存在（基线桥 :454），**没有新造族**。
- 一处需补：`ssh/write-failed` 在自测记录 §一.1 的「稳定形态」表里没有出现，而守卫拦截时返回的正是它（见 P2-1）。

### 2.2 安全（重点）

**守卫覆盖：覆盖，绕不过去。**

- 路径：桥 `ssh-exec`（`host/serial-cli-bridge.js:549-576`）→ `execCommand`（`host/terminal-wait.js:465-768`）→ `session.write(wireText, { source:'agent', actor:'agent' })`（`terminal-wait.js:731-742`）→ `SshTerminalSession.write`（`host/ssh-terminal-session.js:895`）→ `#inspectAgentInput` / `#guardDecision`（`:1339-1365`）→ 命中即抛 `terminal/command-blocked`（`:936-942`），**在写入 PTY 之前**返回。
- 这条与 `ssh_tool` 的 `exec`、桥的 `ssh-write` 是同一条路：既有用例 `test/ssh-command-guard-session.test.mjs:31`（`rm -rf /`）与 `:63`（逐字符 `rm -rf /` 再补 `\r`）证明未命中任何字节写出。A/B/C 黑名单（`host/ssh-command-guard.js`，文档 `docs/SSH-COMMAND-GUARD.md`）没有在 execCommand 里被绕开。
- 唯一显著差异：守卫拦截在 CLI 侧看到的 code 是 `ssh/write-failed`（`terminal-wait.js:741` 把非 `terminal/busy` 一律压平），详情见 P2-1。**这不是安全漏洞**（命令没发出去，且消息里带 `Blocked by A1: …`）。

**注入面：无阻塞项，只有 3 个需要收口的点。**

- CLI 没有任何 `child_process`，`rpc()` 走 `fetch`（`scripts/serial-cli.mjs:542-553`）；argv 是数组解析（`parseArgs`，`:64-82`），不拼 shell。
- 命令是送到远端 PTY 的 shell 文本，和既有 `ssh-write` 同一能力类别（agent 本来就能写任意字节），**不构成新能力**；守卫仍逐行拦。
- 大桥不做本地 shell 展开；标记 token 由 `Date/Math.random` 生成（`terminal-wait.js:429-438`），回显用拆引号写法，注入不到标记协议。
- 需要收口的三点：① 多行命令/超长命令未裁决（P1-2）；② 输出含 `_EXEC_` 会截空 stdout（P1-1）；③ 尾部 `#` 注释会吞掉标记（既有 `buildSentinelCommand` 行为，与本卡无关，见 §2.3 备注）。

### 2.3 ssh-exec 实现

- **复用确认**：桥只做「校验 → 取会话 → 调 `execCommand` → 翻 JSON」，租约、守卫、标记协议、超时、断线都在 `terminal-wait.js`，桥里没有第二份实现。✅
- **映射**（均有对应用例）：
  - 超时 → `ssh/exec-timeout`（`terminal-wait.js:727`），CLI 退出码 1，不挂住（测试 :226）；
  - 断线 → `ssh/disconnected`（`terminal-wait.js:660-679` + 状态帧），测试 :241；
  - 缺会话 → `session/not-found`（桥 :561），空命令/缺 session → `cli/validation-failed`（桥 :551-553），测试 :254；
  - 控制台人类占用 → `terminal/busy`（既有 `ssh_terminal` 用例覆盖，本卡未重复）；
  - 非终端会话 → `ssh/screen-unavailable`（`terminal-wait.js:477-483`）。
- **`ok:true` + `exitCode≠0`**：与 `ssh_tool exec` 同口径（工具返回 `ok:true, exitCode:N`，见 `host/ssh-tool.js:1137-1168`），也符合自测记录 §一.1 的声明；适配层 `Number.isInteger(exitCode)` 保证 `null` 只出现在拿不到标记时。✅
- **超时夹取**：`execTimeout`（桥 :250-256）默认取 `DEFAULT_EXEC_TIMEOUT_MS`（=10000，与 `ssh_tool` 同值）、上限 600000（= `host/ssh-tool.js:25`），与适配层 `clampInt(…, 1000, CLI_TIMEOUT_MS*10)` 对齐。差异只有最小值：`ssh_tool` 要求 10…600000，桥接受 1ms；非法值静默回退 10s 而不是 `cli/validation-failed`（P2-4，非阻塞）。
- **stdout/stderr**：`stderr` 恒为 `''`（桥 :571-572），`stdout` 由 `execOutputText` 从定长屏幕裁出来（桥 :272-294 与兜底 :296-308）。设计上的「不分流」自测记录 §四.1 已声明；但**裁剪只在 sentinel 模式下成立**，shell-integration 模式两个锚点都失效 —— 这是本次新引入的缺陷（P0-2，探针已复现）。
- **备注（既有，不归本卡）**：`buildSentinelCommand` 把 `; printf … "$?"` 附在命令尾部，命令以 `#` 注释或 `&` 结尾时标记会被吞/退出码不准。`ssh_tool exec` 同样如此，不是本卡引入，但 CLI 放开多行后这条路更容易走到。

### 2.4 open 透传

- CLI：`scripts/serial-cli.mjs:623-625`，只在 flag 存在时 `Number()`，否则 `undefined`；桥 `serial-cli-bridge.js:445-447` 原样带给 `service.open`；`open` 的返回值仍是既有 `sessionInfo`。
- 默认：不给三个 flag 时 JSON 里不出现这些键（`JSON.stringify` 丢 `undefined`）→ 桥传 `undefined` → `host/serial-open-options.js:25-27` 不放进去 → serialport 自己的 8-N-1。**行为不变成立。**
- 测试：`test/serial-cli-mcp-gaps.test.mjs:287` 断到 `service.openCalls[0]` 的 `7 / 2 / 'even' + channel:'cli'`，`:307` 断三键 `undefined`。**参数真到达、默认真没变。** ✅
- 缺口（旧基线 P1-4）：`Number('abc') → NaN`、`Number('1.5') → 1.5` 都会在 `serial-open-options.js` 被**静默丢掉**（`Number.isInteger` 过滤），结果是「传了但静默回到 8-N-1」，与 README「参数校验由 Host 侧承担」的说法不符。**rebase 到当前 main 后自动收口**：main 的 `parseSerialOpenOptions`（`host/serial-open-options.js:117-125`，`DATA_BITS_VALUES=[5,6,7,8]`、`STOP_BITS_VALUES=[1,2]`、`PARITY_VALUES=['none','even','odd']`）会拒 NaN/9/1.5 并返回 `session/validation-failed`。合并时补一条 CLI 级用例确认即可。

### 2.5 read 游标

- 语义清楚：`cursor` = 本次 `lines[0]` 的**当前缓冲内绝对行号（0 起）**；`nextCursor = from + window.length`（`bridge:504-519`）；`dropped` 只在 `cursor < windowStart` 时出现，等于「这次少给了多少行」。
- 不带 `--cursor`：`from = windowStart`，窗口仍是最新 `limit` 行，`lines` 内容与改前逐字相同；新增的 `cursor / nextCursor` 是 additive（自测记录 §一.3 已如实写明「附加字段」）。**注意**：commit message 写的「不带游标行为与现状逐字一致」严格说不成立（响应体多了两个键），但交付物的表述是准确的，按「文档口径以自测记录为准」处理，不算缺陷。
- `cursor` 早于窗口起点：从窗口起点交付 + `dropped = windowStart − cursor`，不报错；用例 `:339` 真跑（5 行 → limit 2 → 续读空窗口 → 追加 2 行 → 追加 1 行出窗 → `dropped=1`）。**跨窗口续读测试是真的**（真 CLI 子进程 + 真桥 + 可变快照）。
- 边界不一致（P1-3）：`cursor > totalLines` 时桥钳到 `total`（`:505-507`）返回空窗口、`cursor=total`；MCP 适配层 `readSerial` 的口径是「越界当重新定基」→ 返回 `windowStart` 起的窗口。测试 `:374` 断的是桥的口径（总数为 0 时两者恰好相同，掩盖了差异）。自测记录 §一.3 写「按最新窗口重新定基」也与实现不符（实现是钉在 `total`）。今天不影响（v0 适配层自己算窗口），但自测记录 §四.2 建议后续改用 CLI 的 `cursor` 字段，一改就撞上。
- 命名（P2-2）：`read.dropped`（这次少给的行）与快照的 `droppedLines`（缓冲真溢出丢的行，`host/serial-session.js` 的 `#snapshotFrame` 里有）同名不同义，交付物已声明，建议 README 加一句或改名。

### 2.6 测试质量

- 新增 1 个文件、**11 条**（`test/serial-cli-mcp-gaps.test.mjs`），其中 **10 条真起 CLI 子进程**（`spawn(process.execPath, [CLI, …])`，stdio 走文件，避开受限环境的管道限制），1 条是 `execOutputText` 纯函数用例。桥是真的（`createSerialCliBridge`），只有 `SerialLogService` / SSH 会话是替身 —— 这是正确的缝。
- 覆盖：成功（:189）、非零退出（:210）、超时（:226）、断线（:241）、缺会话/空命令（:254）、`execOutputText` 裁剪（:266）、open 透传（:287）、open 默认（:307）、read 兼容（:323）、跨窗口续读（:339）、越界（:374）。成功用例还断言 `writes[0]` 以 `命令 + '; printf'` 开头，证明走的是真标记协议而不是桩返回。
- 自测记录里的红/绿变异表（M1…M5）可信：M1（CLI 不转参数）、M2（桥忽略 cursor）、M3/M5（整屏直出）、M4（动作名不存在）都指向对应用例。
- 缺口（均非阻塞）：① `--timeout` 夹 600000 无用例（作者已声明，同意非阻塞）；② shell-integration 完成模式无用例（替身 `getShellIntegrationState: () => null`，`:100`，正是 P0-2 没被发现的原因）；③ 没有「守卫拦住 ssh-exec」的 CLI 级用例（交叉覆盖可接受，见 §2.2）；④ 多行/超长命令没有用例，因为还没裁决（P1-2）；⑤ `runCli` 没有超时保护，CLI 挂住会挂住整套（`node --test` 默认不设文件超时），风险低但可留一句注释。

### 2.7 分层与范围

- 改动面严格是 4 个文件 + 1 个新测试文件（`git show --stat`：README 4 行、桥 107 行、CLI 21 行、测试 387 行、自测记录 173 行）。没有碰 `host/terminal-wait.js`、`host/ssh-command-guard.js`、插件装配、Client 一侧；没有删改任何既有测试，结构守卫没有被削弱。
- `execOutputText` 直接从桥导出仅供测试使用，可接受；若嫌公共面变大，可挪到 `terminal-text` 一类 L0 模块（非必须）。
- README（`README.md:96,101`）：动作清单加上 `ssh-exec`、补一段「三处参数口径」是合理且必要的；但有 3 处与事实不合/表述不全，见 P1-5。另外 `README.md:408` 的「自动化测试 791 条」在基线 `0331efc` 与当前 `main` 上都是 791，属既有陈旧项，本卡 +11 条后更陈旧（946），顺手改即可，不算本卡缺陷。

### 2.8 卫生事实（如实报告）

- `git status` 在 `f8206a3` 上是干净的；本卡没有夹带未提交改动。
- 基线 `0331efc` 是**旧 main**：当前 `main` = `b8ebce2`，比基线多 **26 个提交**，且这 26 个提交**正好改了本卡要改的两个文件**：`host/serial-cli-bridge.js`（+128/−36）、`scripts/serial-cli.mjs`（+5）。**合并前必须 rebase 到当前 main**，并且桥的 `open` / `read` / `ssh-write` / `ssh-open` 已被 main 重写（`resolveScope` / `parseSerialOpenOptions` / `decodeWriteData` / `sshConnect`），冲突不能「保留本卡版本」了事。按任务要求，本次不强制 rebase，仅作为事实与合并前置条件报告（P0-1）。
- `docs/` 卫生：`/docs/*` 被 `.gitignore:26` 排除（仅 `!docs/input-colors.png`、`!docs/guard-blocked.png` 两个例外），`git ls-tree HEAD docs/` 只有这两个 png。所以：
  - 本 worktree 里的 `docs/*.md` 是**磁盘上的本地拷贝**（基线落在「docs 不入库」之前，新 worktree 缺文档），不是提交内容；
  - 本地对 `docs/ARCHITECTURE.md` L0 清单补的 `data-batcher` 一行**根本不在 git 里**（`git check-ignore -v docs/ARCHITECTURE.md` → `.gitignore:26`），既不会进本次提交，也无从「提交」——报「未提交」在技术上成立，但更准确的说法是「按设计不入库」；
  - 由此带来的可预期现象：**新克隆 / 新 worktree 里 `npm test` 会有 2 条 docs 结构用例红**（`the documented L0 list matches the real core`、`docs/DETAIL.md must exist`），与本卡改动无关；自测记录 §三.1 已如实写明处理方式（本地补文档，不进提交）。评审同意这个处理。

### 2.9 自跑 `npm test`

在本 worktree（docs 已在本地补齐）实跑：

```text
ℹ tests 946
ℹ pass 946
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ duration_ms 100131.0915
```

新增文件单跑（用与 npm script 相同的 `--test-isolation=none`）：`tests 11 / pass 11 / fail 0 / duration_ms ≈ 3108`。
环境事实：直接 `node --test test/serial-cli-mcp-gaps.test.mjs`（不加 `--test-isolation=none`）在本机会以 `EPERM spawn` 失败——这是测试运行器自己要开管道起子进程、被受限环境挡住，不是用例本身的问题；按 `npm test` 的口径跑即可，别据此误判。

### 2.10 遗留项（点名给 `mcp-server` 卡）

确认：`mcp-server` 分支 `scripts/mcp-host-adapter.mjs` 里

- `:217` 注释「v0 的 CLI 只认 `--port/--baud`：三个打开参数会被它静默丢掉，真开成 8-N-1」；
- `:219` 注释「CLI 一旦开始转发，这句话连同下面的文案要一起摘掉」；
- `:229` 警告文案「v0 的 serial-cli 尚未把数据位/停止位/校验位转给主机，本次实际按 8-N-1 打开（你要求 …）；这些参数在 v1 才生效。」

在本卡合入后**全部成为假话**（`open` 透传用例已证明 `7 / 2 / even` 到 `service.open`）。这正是 `mcp-server` 卡必须摘掉的项，自测记录 §四.1 也点到了。建议在该卡里连 `OPEN_DEFAULTS` / `requested` 那段一起删干净，否则它会向 agent 报假警。

---

## 三、问题清单

### P0-1（合并前置必改，不是本基线缺陷）rebase 后 `ssh-exec` 的会话取用口径必须改成 `{ scope }`

- 位置：`host/serial-cli-bridge.js:554-565`（本分支）
- 现状：`service.getSshTerminalSession(sessionId, projectKey === undefined ? {} : { projectKey })`（`:560`），与基线 `ssh-write` 的旧口径一致。
- 当前 main：`host/serial-service.js:330` 是 `getSshTerminalSession(sessionId, { scope } = {})`，内部 `requireScope(scope)`（`host/project-scope.js:130`）对 `undefined` 直接抛 `TypeError`；main 的 `ssh-write` 已改成 `{ scope }`（main `host/serial-cli-bridge.js:484-487`），`open` 路径在请求入口一次性 `resolveScope`（main `:379`）。
- 后果：若 rebase 时原样保留本行，`ssh-exec` **每次调用都抛 TypeError → 被统一 catch 归成 `cli/failed`**，动作 100% 不可用；若有人图省事把 `{projectKey}` 改名成 `{scope: {projectKey}}`，又会绕过 main 的单请求作用域模型（跨项目取会话）。
- 建议：rebase 时按 main 的写法——请求入口 `const scope = resolveScope({ projectKey: payload.projectKey, dshSessionId: payload.dshSessionId })`，取会话用 `service.getSshTerminalSession(sessionId, { scope })`；并把 `read` 游标补丁重放在 main 的 `getSession(payload.sessionId, { scope })` 版本上（main `:456-469`），别把旧的 `getSession(id)` 带回来。

### P0-2（阻塞）`stdout` 在 shell-integration 完成模式下带上整屏残留

- 位置：`host/serial-cli-bridge.js:258-294`（`EXEC_MARKER_LINE` / `EXEC_ECHO_FRAGMENT` / `execOutputText`）；成因在 `host/terminal-wait.js:487-494`（shell 集成可用时写裸命令、不打标记）。
- 现象：两个锚点都依赖 sentinel —— 结束锚要标记行，开始锚要回显里的 `__DSH` 碎片。`completion === 'shell-integration'` 时既没有标记行、回显里也没有碎片，`start = 0`，于是把**上一条命令残留 + 旧提示符 + 本次命令回显**一起当 stdout 交出去。
- 证据（本机探针，未改仓库；同一段假会话，只切 `getShellIntegrationState`）：

  ```text
  shellSupported=false  completion=sentinel          → "Linux probe 6.1"
  shellSupported=true   completion=shell-integration → "old output from the previous command\ndev@buildbox:~$ ls\nuname -a\nLinux probe 6.1"
  ```

- 触发面：远端 shell 只要发过任意 OSC 133/633 标记，`ShellIntegrationTracker` 就把 `supported` 置真（`host/terminal-shell-integration.js:105`），之后所有 exec 都走这条路。
- 影响：违反 README:101 与自测记录 §一.1 承诺的 stdout 语义，MCP 适配层把这串直接喂给 agent；屏幕上恰好有过往的敏感输出时也会一并交出去。
- 测试缺口：新用例的替身 `getShellIntegrationState: () => null`（`test/serial-cli-mcp-gaps.test.mjs:100`），只覆盖 sentinel。
- 建议（任选其一，并要求补用例）：① 只有 `completion === 'sentinel'` 才用标记锚，其他模式改用「最后一行等于命令本身（去尾空白）」做开始锚；② 让 `execCommand` 在 shell-integration 模式也打一行标记（共享模块改一处，需评估对 `ssh_tool exec` 的影响）；③ 若判定短期不修，必须在 README 与自测记录里明说「`completion !== 'sentinel'` 时 stdout 为屏幕裁切、可能含残留」，并把 `completion` 字段纳入对外契约。

### P1-1 输出自身含 `__DSH` / `_EXEC_` / `%s%d__` 时 stdout 被截短甚至截空

- 位置：`host/serial-cli-bridge.js:260`（碎片正则太宽）、`:286-292`（取最后一个命中行当开始锚）。
- 证据（探针）：屏幕为「回显 / 输出里含 `_EXEC_` 的行 / 标记行 / 提示符」时，`execOutputText` 返回 `""`。本仓库自己的源码里满屏 `_EXEC_`，agent 一条 `grep -n _EXEC_ host/terminal-wait.js` 就会踩中。
- 建议：开始锚改成「整行包含完整的 `__DSH_EXEC_<token>_` 前缀」，或由 `buildSentinelCommand` 把 token/pattern 回传给桥按 token 裁；至少把 `_EXEC_`、`%s%d__` 这两个宽碎片收窄。

### P1-2 `ssh-exec` 没有沿用 `ssh_tool exec` 的入参裁决（单行 + 8000 字符）

- 位置：`host/serial-cli-bridge.js:552-553` 只做 `trim()` 非空，对比 `host/ssh-tool.js:518-528`（`MAX_COMMAND_CHARS = 8000`、`/[\r\n]/` 直接拒、提示「exec command must be a single line」）。
- 后果：多行命令可经 CLI 直送 PTY，而 `; printf` 只挂在最后一行 → 退出码只反映最后一行；与工具描述「one non-empty single-line command」不一致。守卫仍逐行拦，**不是绕过**，但 CLI 成了比工具更宽的 exec 通道。
- 建议：桥里补 `[\r\n]` 与长度上限，返回 `cli/validation-failed`；若刻意放宽，就在 README 明说允许什么、退出码代表哪一行。

### P1-3 `read` 的 `cursor > totalLines` 口径与 MCP 适配层相反

- 位置：`host/serial-cli-bridge.js:504-510`；对照 `mcp-server` `scripts/mcp-host-adapter.mjs` 的 `readSerial`（`from = cursor<=total ? cursor : windowStart`）。
- 现象：`total=8, limit=2, cursor=99` → 桥返回空窗口、`cursor=8`；适配层口径是返回窗口 6..8。自测记录 §一.3 的「按最新窗口重新定基」与实现（钉在 `total`）不符；测试 `:374` 因为 `total=0` 恰好两者同形，没暴露差异。
- 建议：`cursor > total` 时取 `windowStart`（与适配层同义）；或把这处差异写进 README / 自测记录，免得 `mcp-server` 后续采纳 `--cursor`（其 §四.2 建议项）时踩坑。

### P1-4 `open` 三参数缺值域裁决（旧基线；rebase 后由 main 收口）

- 位置：`scripts/serial-cli.mjs:623-625`（`Number()` 后直送）→ 本分支桥 `:445-447` → `host/serial-open-options.js:25-27`（`Number.isInteger` 过滤，不报错）。
- 现象：`--data-bits abc` → NaN 被丢 → 静默 8；`--stop-bits 1.5` → 静默 1；`--data-bits 9` → 交给驱动报错，码不在族的语义内。与 README 兼容性段「参数校验由 Host 侧承担」不符。
- 建议：rebase 到 main 后 `parseSerialOpenOptions`（main `host/serial-open-options.js:117-125`）已能拒 NaN/9/1.5 并返回 `session/validation-failed`；合并前补一条 CLI 级用例把这条锁住（`--data-bits abc` → `session/validation-failed`）。

### P1-5 README 三处表述与事实不合 / 不全

- `README.md:101`：「`--data-bits/--stop-bits/--parity` **原样透传**给宿主」——实际做了 `Number()` 转换，应写「转成数字后透传」。
- 同句：`ssh-exec` 只说返回 `{stdout, stderr, exitCode}`——没写 `stderr` 恒为 `""`、`stdout` 取自定长终端屏幕（可能被截断）、`--timeout` 默认 10000ms / 上限 600000ms。这三件都是调用方会直接依赖的事实。
- `README.md:408`：「自动化测试 **791 条**」——基线 `0331efc` 与当前 `main` 都是 791（既有陈旧），本卡 +11 后应为 946；顺手改，别留给下一张卡。

### P2-1 守卫/写入错误码被压平（既有行为，本卡未引入）

`host/terminal-wait.js:739-741` 把 `terminal/command-blocked`、`session/not-connected` 这类写前异常都压成 `ssh/write-failed`。与 `ssh_tool exec` 完全一致，所以不算本卡缺陷；但 CLI 调用方分不出「被守卫拦」和「写失败」（只有消息里的 `Blocked by A1: …`），自测记录 §一.1 的错误表也缺这一行。建议补一行文档即可。

### P2-2 `dropped` 与 `droppedLines` 同名不同义

`read.dropped` = 这次相对窗口少给的行；快照里的 `droppedLines` = 缓冲真溢出丢的行（`host/serial-session.js` `#snapshotFrame`）。自测记录 §四.5 已声明，建议 README 一句说明或改名 `skipped`。

### P2-3 标记正则与 sentinel token 字母表隐性耦合

桥的 `EXEC_MARKER_LINE` 只认 `[0-9a-z]` 的 token（`host/serial-cli-bridge.js:258`），而 `terminal-wait.js:399-408` 的 `sentinelText` 允许 `[A-Za-z0-9_.-]`。本卡桥不传 `sentinelText`，所以现在不出问题；将来若有人传自定义标记，`execOutputText` 会静默退回兜底路径。建议由 `buildSentinelCommand` 回传 token/pattern，桥按 token 裁。

### P2-4 `--timeout` 夹取与非法值处理

- 600000 上限没有用例（作者已声明非阻塞，同意）；`execTimeout` 未导出，只能黑盒测。
- 非法值（`0` / 负数 / 小数 / 非数字）静默回退 10s，而 `ssh_tool` 对同类输入是 `invalidArguments`（`host/ssh-tool.js:448-451`）。建议至少与工具口径对齐或在 README 注明。

### P2-5 测试稳定性小项

`runCli` 没有超时保护（一个挂住的 CLI 会挂住整套）；`node --test` 直接单跑文件在本机受限环境下会以 `EPERM spawn` 失败（运行器起子进程需要管道），需用 `--test-isolation=none`，值得在测试文件顶部注释一句，省下下一位评审半小时。

---

## 四、放行条件与复现证据

**放行条件（满足即可转 🟢）**

1. P0-2 修掉并补一条 shell-integration 模式用例（或在 README/自测记录里把它降级成明确契约，二者择一，但必须写清）。
2. rebase 到当前 `main`，并按 P0-1 把 `ssh-exec` 的会话取用改成 `{ scope }`，重放 `read` 游标补丁到 main 的 `getSession(...,{scope})` 版本；rebase 后重跑 `npm test`（届时总数不再等于 946）。
3. P1-1…P1-5 建议同卡修；其中 P1-5（README 三句）与 P1-4 用例成本很低，建议不要再开卡。
4. `mcp-server` 卡摘掉 §2.10 的注释与警告文案（不属本卡，但必须有人做）。

**复现命令（本次实际执行）**

```sh
git show --stat f8206a3                 # 5 个文件，688 行
git status                             # 干净（本报告为未跟踪文件）
git rev-list --count 0331efc..main     # 26：基线是旧 main
git diff --stat 0331efc..main -- host/serial-cli-bridge.js scripts/serial-cli.mjs
                                        # 128 (+/−) 与 +5：rebase 必冲突区
git ls-tree HEAD docs/                 # 只有两张 png
git check-ignore -v docs/ARCHITECTURE.md   # .gitignore:26 → 本地拷贝，不入库
npm test                               # 946 / 946 / 0，~100s
node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs   # 11 / 11，~3.1s
```

**未做的事**：没有改任何代码、没有提交、没有 push、没有 rebase、没有 `git clean` / `git worktree prune|remove`。只读对照用的临时副本（`mcp-server` 的适配层、`main` 的几个文件）与两段探针脚本都写在 `%TEMP%`，未进仓库；因沙箱不允许删工作区外的文件，它们仍留在临时目录（`%TEMP%\exec-probe*.mjs` 等），对仓库无影响。
