# 复评报告 · U-cli-mcp-gaps（item 47 返工）：ssh-exec 标记区间 / open 透传 / read 游标

- 评审人：严过关（代码评审，复评）
- 对象：分支 `cli-gaps`，返工提交 **`b54b750`**（已 rebase 到当前 main `b8ebce2`）
- 上一轮评审：同工作区 `deliverables/U-cli-mcp-gaps-评审报告.md`（🟡，阻塞 P0-2 + 合并前置 P0-1）
- 本轮范围：只核上一轮阻塞/前置是否闭环 + 返工是否引入新问题；改动面 `host/serial-cli-bridge.js`、`scripts/serial-cli.mjs`、`test/serial-cli-mcp-gaps.test.mjs`、`README.md`、`deliverables/U-cli-mcp-gaps-自测记录.md`
- 方式：**只读**。未改工作区代码、未提交、未 push；未执行 `git worktree prune/remove`、未执行 `git clean`。变异验证与对抗探针都在 `%TEMP%` 的副本/脚本里做，副本已恢复成与工作区逐字节相同。
- 本报告路径：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-gaps/deliverables/U-cli-mcp-gaps-复评报告.md`

---

## 一、结论：🟡 有条件通过

**P0-2 已闭环，P0-1 已闭环，阻塞项 0 个**（没有任何形态会把上一条残留当成**完整输出**（`complete:true`）交出去，也没有守卫绕过/注入面；唯一的带残渣路径是「只有 END、BEGIN 从未打印」的构造屏幕，且 `complete:false`，见 C-3）。但返工的新锚点有 **1 个真实的数据丢失面**、README 有 **1 处与实际行为相反的说法**，另有 **1 条分支与验收口径不一致**需要裁定；这三件都很小，请在合并前收口（详见 §三 的 C-1/C-2/C-3）。修完即可进合并门。

- ✅ **P0-2（上一轮阻塞）**：stdout 改成按桥自打的 `__DSH_SSH_BEGIN/END_<token>__` 区间裁，**与 sentinel / shell-integration 两种完成模式解耦**。我用真 POSIX shell（Git Bash）跑出 16 种命令形态的真实屏幕，再喂给仓库里的 `execOutputText`，并用真桥 + 假会话端到端跑了 17 次：上一轮那个「整屏残留 + 旧提示符 + 回显」的形态，现在两种完成模式下都只交本次输出。
- ✅ **P0-1（上一轮合并前置）**：rebase 到 `b8ebce2`，`git rev-list --count main ^HEAD` = **0**；作用域在 `handleRpc` 入口一次 `resolveScope`（bridge:472），`ssh-exec` 取会话用 `getSshTerminalSession(sessionId, { scope })`（bridge:626），`read` 用 `getSession(payload.sessionId, { scope })`（bridge:550），`open` 仍走 `parseSerialOpenOptions`（bridge:493），`write` 仍走 `decodeWriteData`（bridge:597），`ssh-open` 仍走 `sshConnect.open`（bridge:539），`stream` 仍是 `findSerialSession({ scope })`（bridge:716）——main 的新能力一行没被改回去。
- ✅ **回归锁真的会红**：替身对 undefined scope 调用 main 的真 `requireScope`（测试 :178 / :189）。我把 `getSshTerminalSession(sessionId, { scope })` 变异成 `{}` 后 **7 条 ssh-exec 用例全红**（其余 7 条绿），把 `execOutputText` 变异成「整屏直出」后 **5 条红**，把 `read` 越界改回「钉在末尾」后 **1 条红**（详见 §四 变异表）。
- ✅ **安全**：守卫仍覆盖 `ssh-exec`（包装后的整行进 `session.write(source:'agent')`），我用生产默认 A 档状态实测 A1/A10 在包装后仍 block，放行清单不误拦；入参单行 + ≤8000 字符裁决把 `\r\n` 拒在门外，没有 argv 注入面。
- ✅ **测试与卫生**：`npm test` 实跑 **1019 / pass 1019 / fail 0**（`duration_ms` 102553）；新增文件单跑 14/14（`--test-isolation=none`）；`git show --stat b54b750` 只有允许的 6 个文件；工作区无未跟踪残留；没有 `origin/cli-gaps`，未 push。

不给 🟢 的唯一原因是 C-1：**输出不以换行结尾的命令（`printf no-newline`、`cat` 一个没有尾换行的文件、`base64 -w0`、`head -c` 这类）现在会整段丢输出**（`stdout:""` + `stdoutComplete:false`）。这不算「交残渣」（安全），但它是 stdout 这个主功能上的一类真实丢失，而且一旦走到 MCP 层，`stdoutComplete` 没被转发，agent 看到的是「空输出 + exitCode 0」，等于静默。一行 `printf` 的差别，值得在合并前修掉。

---

## 二、必核项逐条核对（对应任务第 1–7 项）

| # | 必核项 | 判定 | 一句话证据 |
|---|---|---|---|
| 1 | rebase 到当前 main、冲突按新语义解、main 能力没被改回 | ✅ | `main ^HEAD` = 0；六处 main 新语义原样保留（见 §一） |
| 2 | P0-2 修法与对抗用例 | ✅ 闭环 / ⚠️ 1 个数据丢失面（C-1） | 24 项对抗矩阵：0 项以 `complete:true` 交残渣；2 项红同根因（END 标记没落在独立行） |
| 3 | P0-1 回归锁 + 变异验证 | ✅ | 替身用真 `requireScope`；变异后 7 红 |
| 4 | P1-1…P1-4、P2-3/4/5 顺手项 | ✅ 全部落地 | 逐条见 §2.4 |
| 5 | 安全：守卫、注入面 | ✅ | 包装后 A1/A10 仍 block；单行/8000/timeout 裁决生效 |
| 6 | 测试与卫生：数字、文件面、未 push | ✅ | 1019/1019/0；6 文件；无 origin 分支；无残留 |
| 7 | README 与实现逐条一致 | ⚠️ 6 条对 1 条错 | `#`/`&` 那条错误见 C-2 |

### 2.1 rebase

```text
git rev-parse --short main            → b8ebce2
git rev-list --count main ^HEAD       → 0            # 已跟 main 齐平
git rev-list --count HEAD ^main       → 1            # 只有本卡这一个提交
git show --name-only b54b750          → README.md
                                        deliverables/U-cli-mcp-gaps-自测记录.md
                                        deliverables/U-cli-mcp-gaps-评审报告.md
                                        host/serial-cli-bridge.js
                                        scripts/serial-cli.mjs
                                        test/serial-cli-mcp-gaps.test.mjs
```

冲突解在 main 的新语义上（不是「保留本卡版本」）：`handleRpc` 入口 `const scope = resolveScope({ projectKey, dshSessionId })`（bridge:472）一次解析，`open` 走 `parseSerialOpenOptions` 并把 `projectKey/dshSessionId` 条件传入（bridge:493-505），`write` 走 `decodeWriteData`（bridge:597），`close`/`read`/`ssh-write`/`ssh-exec` 全部把同一个 `scope` 交给服务层（:544 / :550 / :595 / :626），`stream` 仍是 `findSerialSession({ sessionId, scope })`（:716）。**没有把 main 的任何新能力改回去。**

### 2.2 P0-2 的修法与对抗结果（重点）

修法本身是对的，且比上一轮的锚点强一个量级：桥自己把命令包进随机 token 的 `__DSH_SSH_BEGIN_<token>__` / `__DSH_SSH_END_<token>__` 区间（bridge:295-305），标记字面量在线上拆引号书写（`"__DSH""_SSH_END_<token>__"`），回显里拼不出连续标记；`execOutputText` 只认**整行等值**的标记（bridge:326-331），因此与完成模式（sentinel / shell-integration）完全解耦；`(exit $__dsh_rc)` 留在最后，把用户命令的退出码同时交给 sentinel 的 `$?` 和 OSC 133 的 D 码（两种模式实测都是 3）。

**对抗矩阵（真 POSIX shell 录制 + 真桥端到端；绿=只交本次输出，红=丢/错，黄=安全但降级）**

| # | 形态 | 结果 | 判定 |
|---|---|---|---|
| 1 | 普通输出（sentinel 模式） | `"MSYS_NT-10.0-19044"` complete=true | 🟢 |
| 2 | 普通输出（shell-integration 模式，屏幕预置上一条残留+旧提示符） | 只交本次输出，complete=true（上一轮的 P0-2 形态） | 🟢 |
| 3 | 输出本身含 `_EXEC_` / `__DSH_EXEC_x_0__` / `__DSH` 碎片 | 原样交付，不被当边界 | 🟢 |
| 4 | 输出含 `__DSH_SSH_BEGIN`（不含 token，如 `echo __DSH_SSH_BEGIN`） | 原样交付 | 🟢 |
| 5 | 输出含**真实 token** 的 BEGIN 标记（模拟攻击者已知 token） | 取第一个 BEGIN，仍正确 | 🟢 |
| 6 | 输出含**真实 token** 的 END 标记且早到 | 在早到的 END 处截断，complete=true | 🟡 需知道随机 token；截断但不交残渣 |
| 7 | 命令回显（真 shell 回显为 `"__DSH""_SSH_BEGIN_<token>__"`）骗过标记 | 不命中（等值比较） | 🟢 |
| 8 | 标记被窄终端折成两行 | `""` + false | 🟡 安全但丢输出（P2-2） |
| 9 | CRLF 远端（行尾 `\r`） | 输出干净，`\r` 被 sanitize 掉 | 🟢 |
| 10 | 输出恰好以 BEGIN 文字结尾且无尾换行 | END 粘在输出行 → `""` + false | 🔴 与 #14 同根因 |
| 11 | 两端标记顺序颠倒 / 只有 END 在前 | `""` + false | 🟢 |
| 12 | 一个标记都打不出来（非 POSIX 远端，但能完成） | `""` + false，不交残渣 | 🟢 |
| 13 | 空输出（`true`） | `""` + **true**（能区分「真没输出」） | 🟢 |
| 14 | **输出不以换行结尾**（`printf no-newline`、`cat` 无尾换行文件） | `""` + false，**整段输出丢失** | 🔴 C-1 |
| 15 | 尾部 `#` 注释（sentinel 模式） | `ssh/exec-timeout`（END 与 sentinel 都被注释掉） | 🔴 与 README 说法相反（C-2） |
| 16 | 尾部 `#` 注释（shell-integration 模式） | `""` + false | 🟢 |
| 17 | 尾部 `&` 后台（sentinel 模式） | **`&;` 是语法错误，整行一个字都不执行** → `ssh/exec-timeout` | 🔴 C-2 |
| 18 | 尾部 `&` 后台（shell-integration 模式） | `""` + false，exitCode=2 | 🟢 |
| 19 | 只有 END（构造屏幕：BEGIN 从未打印，END 之前还有旧行） | 返回 END 前的旧行（含残渣）+ false | 🟡 构造场景（C-3） |
| 20 | 只有 END（真实长输出把 BEGIN 与回显一起滚出屏幕） | 返回输出尾部 + false（正确） | 🟢 |
| 21 | 只有 BEGIN、END 缺失 | `""` + false | 🟢 |
| 22 | 非零退出（`sh -c "…; exit 3"`）两种完成模式 | exitCode=3 且输出无误（两种模式一致） | 🟢 |
| 23 | 守卫：`rm -rf /`、`rm -rf / #`、`echo ok; rm -rf /`、`shutdown -h now` 包进 wrapper 后 | 全部 block（A1/A10）；`rm -rf ./build`、`uname -s` 放行 | 🟢 |
| 24 | 入参：多行、8001 字符、timeout `0/-5/abc/700000` | 全部 `cli/validation-failed`；8000 字符接受 | 🟢 |

**根因归类（同一根因的合并说明）**：
- #10 与 #14 同一根因：**结束标记那句 `printf '%s\n'`（bridge:304）没有前导换行**，而 `buildSentinelCommand` 的 sentinel 是 `printf '\n%s%d__\n'`（terminal-wait.js:434，人家早就处理了这件事）。于是输出不换行结尾时 END 粘在最后一行，`at()` 的整行等值判定失败 → 走空分支。
- #15 与 #17 同一根因（文档）：README:110 把 `#`/`&` 的后果写成「`stdoutComplete:false`」，但 sentinel 模式（远端没有 OSC 133 时的默认路径）里 `#` 会把 END 与 sentinel 一起注释掉、`&` 直接造成 `&;` 语法错误，**两者都是 `ssh/exec-timeout`**，不是 `stdoutComplete:false`。真实行为本身可接受（不交错内容），错的是文档。
- 其余绿项集中在两个机制上：①标记是随机 token 且回显拆引号（#3/#4/#5/#7/#9）；②标记不全就留空（#8/#11/#12/#21）。**没有一项绿是靠运气**。

证据（真 shell 录制的原始字节，仅示例两条）：

```text
no-trailing-newline.raw = "__DSH_SSH_BEGIN_probetoken__\nno-newline__DSH_SSH_END_probetoken__\n\n__DSH_EXEC_probetok_0__\n"
cat-file-no-newline.raw = "__DSH_SSH_BEGIN_probetoken__\nfile-content__DSH_SSH_END_probetoken__\n\n__DSH_EXEC_probetok_0__\n"
```

端到端（真桥 + 假会话回放同一份字节）：

```text
normal [sentinel]:              ok=true code=0 complete=true  stdout="MSYS_NT-10.0-19044"
normal [shell-integration]:     ok=true code=0 complete=true  stdout="MSYS_NT-10.0-19044"
no-trailing-newline [sentinel]: ok=true code=0 complete=false stdout=""
cat-file-no-newline [sentinel]: ok=true code=0 complete=false stdout=""
trailing-comment [sentinel]:    ok=false code=ssh/exec-timeout
trailing-amp [sentinel]:        ok=false code=ssh/exec-timeout
non-POSIX (标记全无):            ok=true  complete=false stdout=""
```

### 2.3 P0-1 回归锁

- 替身不再恒 `null`：`ssh-exec-si` 返回 `{ supported: true }` 并发 `command-finished` 帧（测试 :124），sentinel / shell-integration 两条完成路径都覆盖到。
- 替身照 main 的真函数锁作用域：`getSession` / `getSshTerminalSession` 里直接 `requireScope(scope)`（测试 :178 / :189，`import { requireScope } from '../host/project-scope.js'`），不是自己手写一个 throw。
- 变异验证（在 `%TEMP%` 副本里改、跑、恢复）：把两处 `getSshTerminalSession(sessionId, { scope })` 改成 `{}` → **7 红 / 7 绿**，红的正好是全部 ssh-exec 用例（`cli/failed` TypeError），与自测记录里的 M6 一致。**这条锁是真的。**

### 2.4 P1/P2 顺手项

| 项 | 实现位置 | 复核结果 |
|---|---|---|
| P1-1 按标记精确裁剪（不再靠 `_EXEC_` 碎片猜） | bridge:322-341 | ✅ 输出含 `_EXEC_`/`__DSH`/`%s%d__` 原样交付（矩阵 #3/#4） |
| P1-2 单行 + ≤8000 字符 | bridge:613-618 | ✅ 多行 / 8001 拒绝为 `cli/validation-failed`；8000 接受 |
| P1-3 read 越界与适配层同义重新定基 | bridge:558-566 | ✅ `cursor > total` → `windowStart`；变异回「钉在末尾」正好 1 红 |
| P1-4 open 走 main 的 `parseSerialOpenOptions` + CLI 级用例 | bridge:493；测试 :464 | ✅ `--data-bits abc / 9` → `session/validation-failed`，`service.open` 一次未被调用 |
| P2-3 标记正则与 token 字母表解耦 | bridge:326-331 | ✅ 改成整行字符串等值，不再有正则字母表耦合 |
| P2-4 timeout 非法值报错 | bridge:265-280（`execTimeout`） | ✅ `0/-5/abc/700000` 全部 `cli/validation-failed`，`null`（CLI 里 NaN→null）也拒；缺省仍 10000 |
| P2-5 `runCli` 30s 兜底 | 测试 :25 / :74 | ✅ 有 kill 兜底；文件头写明单跑必须 `--test-isolation=none` |
| 未新造错误码族 | bridge 全量 `failure('…')` | ✅ 只有 `cli/` `session/` `ssh/` `flash/` 既有族（新增的只有 `cli/validation-failed`，基线就有） |
| 未改插件其他行为 | `git show --name-only` | ✅ 6 个文件，没碰 `terminal-wait.js` / `ssh-tool.js` / 装配 / Client |

### 2.5 安全

- 守卫：`ssh-exec` 仍然把**包装后的整行**交给 `execCommand` → `session.write(wire, { source:'agent' })` → `SshTerminalSession.write`（`host/ssh-terminal-session.js:895`）的 `#inspectAgentInput`（`:1339-1365`）与守卫判定/拦截（`:928-942`），在写 PTY 之前抛 `terminal/command-blocked`。我用生产默认状态（`new SshCommandGuard({})`，A 档 enabled、B/C 默认关）实测：包进 wrapper 的 `rm -rf /`、`rm -rf / #`、`echo ok; rm -rf /`、`shutdown -h now` 全部 `block`（A1/A10），`rm -rf ./build`、`uname -s` 放行。**没有新入口绕过守卫。**
- 注入面：命令被 `trim()` 后强制单行（`[\r\n]` 直接拒，bridge:616-618）且 ≤8000，包装前缀/后缀是固定字面量，token 由 `Date/Math.random` 生成（bridge:297）；CLI 侧仍是数组 argv + `fetch`，没有任何 `child_process`/shell 拼接。守卫的按行检查也不会被拆行绕过（守卫看的是包装后同一行）。
- 唯一遗留（非本卡引入）：守卫拦截在 CLI 侧仍显示为 `ssh/write-failed`（`terminal-wait.js:739-741` 压平），与 `ssh_tool exec` 一致，自测记录 §一.1 已点明。

### 2.6 测试与卫生

```text
npm test                                  → tests 1019 / pass 1019 / fail 0 / duration_ms 102553
node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs → tests 14 / pass 14 / fail 0（约 6.4s）
git status --porcelain                    → 空（本报告是评审后新增的未跟踪文件）
git branch -r --list "*cli-gaps*"         → 空（无 origin 分支）
git rev-list --count origin/main..HEAD    → 27（1 本卡 + 26 个 main 自己的未推提交）
```

- 新增用例 14 条，其中 7 条 ssh-exec 覆盖成功/两模式/标记缺失/非零退出/超时/断线/入参裁决，1 条 `execOutputText` 纯函数，3 条 open，3 条 read。真 CLI 子进程 + 真桥，只有串口/SSH 会话是替身——缝选得对。
- **替身保真度缺口（P2-3）**：`createExecTerminal` 把输出按「行数组」建模（测试 :148 `double.lines.push(...(outcome.output ?? []))`），真实 PTY 是字节流；所以「不换行结尾」「长行折行」「屏幕滚动」这三类形态在现有用例里**根本无法表达**——C-1 就是这样漏掉的。建议把替身改成「往一个字符串缓冲追加字节、按 `\n` 切行」，再加一条 `printf no-newline` 用例。

### 2.7 README 与实现逐条核对

| README | 说法 | 与实现 |
|---|---|---|
| :103 | `--data-bits/--stop-bits/--parity` 转数字后透传；非数字/越界由 Host 拒收 `session/validation-failed` | ✅（`serial-cli.mjs:623-625` + main 的 `parseSerialOpenOptions`；用例 :464） |
| :104 | `read` 游标绝对行号 / `dropped` 与 `droppedLines` 不同义 / 越界重新定基 | ✅（bridge:555-566） |
| :105 | 单行、≤8000、返回 `{stdout, stderr, exitCode, stdoutComplete}` | ✅（bridge:613-618、634-646） |
| :107 | `stderr` 恒为空 | ✅（bridge:640） |
| :108 | stdout 取自定长屏幕；标记不全都 `stdoutComplete:false`，可能为空，绝不把残渣当输出 | ✅ 基本准确，但「只有 END」分支会返回 END 前的行（见 C-3），措辞宜收一点 |
| :109 | timeout 默认 10000 / 上限 600000 / 非法值 `cli/validation-failed`；POSIX 限制 | ✅（bridge:256-280、619-620） |
| :110 | 命令以 `#`/`&` 结尾 → `stdoutComplete:false`（不会给出错误内容） | ❌ **与 sentinel 模式实际行为相反**：两种情况都是 `ssh/exec-timeout`（`&` 更是 `&;` 语法错误，整行不执行）。`&` 在 shell-integration 模式才是 `stdoutComplete:false`。见 C-2 |
| :417 | 自动化测试 1019 条 | ✅（实跑 1019） |

自测记录（`deliverables/U-cli-mcp-gaps-自测记录.md`）与实测一致：rebase 说明、M1/M2/M3/M5/M6 变异表、1019 条、docs 纳入版本库的处理都属实；其 §四.4 对 `#`/`&` 的说法与 README 同样偏乐观（同样归 C-2）。

---

## 三、问题清单

### C-1（建议合并前修，代码 1 行 + 1 条用例）输出不以换行结尾时整段 stdout 丢失

- 位置：`host/serial-cli-bridge.js:304`（结束标记 `printf '%s\n' ${quoted(end)}`），消费端 `:326-331` 要求「整行等值」。
- 现象：命令最后一行没有 `\n` 时，END 标记会粘在该行尾部（`file-content__DSH_SSH_END_<token>__`），整行等值判定失败 → 落到 `''` + `complete:false`。**不是截断到丢了末尾几行，而是整段丢。**
- 真实命中面：`printf`、`echo -n`、`cat` 一个没有尾换行的文件、`base64 -w0`、`head -c`、`tr -d '\n'`——agent 做设备/配置探测时常踩。
- 为什么必须当回事：到了 MCP 层，`execSsh` 只转发 `stdout/stderr/exitCode`（`mcp-server` 的 `scripts/mcp-host-adapter.mjs`），`stdoutComplete` 被丢掉 → **agent 看到「空输出 + exitCode 0」，没有任何提示**。
- 建议：结束标记改成 `printf '\n%s\n'`（与 `buildSentinelCommand` 的 `printf '\n%s%d__\n'`（`host/terminal-wait.js:434`）同写法），并在区间裁剪时去掉因前导换行产生的那一个尾部空行；补一条「字节流」用例（`printf no-newline`、`cat` 无尾换行文件）。改完矩阵 #10/#14 应变绿，其余形态不受影响（真要保守，也可让 `at()` 对 END 允许「行尾等于标记」并裁掉标记前的字符）。

### C-2（建议合并前修，文档）README:110 对 `#`/`&` 的后果写错

- 位置：`README.md:110`（自测记录 §四.4 同）。
- 实际（真 bash 实测 + 端到端）：`#` 结尾 → sentinel 模式 END 与 sentinel 一起被注释 → **`ssh/exec-timeout`**（默认等 10s）；`&` 结尾 → 包装后是 `… &; __dsh_rc=$?` → **语法错误，整行一个字都不执行**（连 BEGIN 都不打）→ sentinel 模式同样是 `ssh/exec-timeout`，shell-integration 模式才是 `stdoutComplete:false`（exitCode=2）。
- 建议二选一：① 把 README 改成「`#`/`&` 结尾：sentinel 模式会以 `ssh/exec-timeout` 结束，shell-integration 模式返回 `stdoutComplete:false`；请改用 `ssh-write`」；② 或者在桥里对以 `#`/`&` 结尾的命令提前判 `cli/validation-failed`（更像「同口径裁决」的做法，也比让调用方等 10 秒好）。①成本最低，②体验最好。

### C-3（需裁定，行为/口径）「只有 END」分支不是空 stdout，与验收口径不一致

- 位置：`host/serial-cli-bridge.js:337-339`。
- 现状：`beginAt < 0 && endAt >= 0` 时返回 END 之前的**整段屏幕** + `complete:false`。代码注释的假设是「BEGIN 滚出屏幕了，所以它之前的行都是本次输出」——真实长输出滚动时这个假设成立（矩阵 #20，结果正确）。
- 反例（构造屏幕，`at()` 纯函数实测）：若 BEGIN 从未打印但 END 打印了，END 之前会带上旧提示符与残渣（矩阵 #19；因为 `complete:false`，调用方仍被提示）。要造出这种屏幕需要「BEGIN 那句 printf 失败但 END 那句成功」或命令自己把 BEGIN 行抹掉（clear/alt-screen），现实中很难，但不是不可能。
- 与验收口径的关系：任务要求「标记不全时 stdout 为空」，这一支不是空。建议二选一：① 按口径改成留空（更严格，但丢掉「BEGIN 滚出」时的输出尾部）；② 保留现状，但在 README:108 把这个假设写明（「只有结束标记时，返回它之前的行并标 `stdoutComplete:false`，前提是开始标记被屏幕滚出」）。我倾向 ②，语义更实用；无论选哪个，README 的「绝不把上一条命令的残渣当输出」需要按选定的规则收措辞。

### P2-1（记录）守卫拦截在 CLI 侧仍是 `ssh/write-failed`

`host/terminal-wait.js:739-741` 把非 `terminal/busy` 的写前异常压平成 `ssh/write-failed`，与本卡前的 `ssh_tool exec` 完全一致，不属本卡缺陷；自测记录已点名。若要区分「被守卫拦」，得改共享模块（另卡）。

### P2-2（记录/局限）标记被终端折行时 stdout 为空

标记约 38 字符，默认 `cols=120`（`host/terminal-screen.js:27`）不会折行；但用户把面板拖到 <40 列时，BEGIN 会折成两行 → `at()` 不命中 → `""` + false（矩阵 #8）。安全但降级，建议 README 的「已知边界」里带一句「终端宽度小于标记长度时无法定位输出」。

### P2-3（建议）测试替身按「行」建模，测不到字节流形态

见 §2.6。C-1/C-2 都因此漏检；改成字节流缓冲后，建议顺手把「长行折行」「屏幕滚动」也做成用例。另外 8000 字符上限只有裁决、没有边界用例（作者已声明非阻塞，同意）。

### P2-4（记录）`stdoutComplete` 没有过 MCP 层

`mcp-server` 的 `execSsh` 只转发 `stdout/stderr/exitCode`，bridge 新加的 `stdoutComplete` 在 MCP 边界被丢掉（自测记录 §四.8 也提到「若要利用 `stdoutComplete`，需在工具层决定怎么呈现」）。建议在 `mcp-server` 卡里顺手转发（additive 字段），否则「输出不完整」这件事到 agent 就消失了。

### P2-5（记录）长命令的回显会吃掉屏幕

包装后命令最长 ~8100 字符，回显在 120 列下约 68 行，屏幕只有一屏；命令很长时 BEGIN 很容易被输出挤出屏幕 → `stdoutComplete:false`。6000+ 字符的命令实际只能拿到尾部。属屏幕尺寸限制，README 的「输出长于屏幕会被截断」已覆盖大意，可不改；若要改，建议在 README 点明「命令本身越长，能可靠捕获的输出越少」。

---

## 四、卫生事实、放行条件与复现证据

### 4.1 卫生事实

- `git rev-list --count main ^HEAD` = **0**；`HEAD ^main` = 1（只有本卡）。baseline 声明「原 0331efc、落后 26 个提交」与事实一致。
- 提交面正好 6 个文件，全部在允许清单内；工作区 `git status --porcelain` 为空（本报告是评审后新增的未跟踪文件）。
- **没有 push**：`git branch -r --list "*cli-gaps*"` 为空；本地 `main` 自己也没推（`origin/main..main` = 26），所以「`origin/main..HEAD` = 27」不表示本卡推过。
- docs 卫生已经变了（上一轮的事实作废）：rebase 后 `/docs/*` 不再被 `.gitignore` 排除，`git ls-files docs` = 34 个文件，`git check-ignore -v docs/ARCHITECTURE.md` 不再命中（exit 1）。上一轮那份「本地补的 `data-batcher` 一行」也不存在了——main 的 `d65b18a` 已删掉 `host/data-batcher.js`，`test/architecture.test.mjs` 的 `L0_MODULES` 不再含它，所以被跟踪的 `docs/ARCHITECTURE.md` 不含它、架构用例照样绿。**本轮没有任何「靠本地拷贝补 docs」的隐情。**
- 上一轮的 `deliverables/U-cli-mcp-gaps-评审报告.md` 已被并进本卡的提交（历史评审记录，正常）；其中关于 docs 卫生的段落按上面的新事实已被取代。

### 4.2 变异表（都在 `%TEMP%` 副本里做，跑完恢复；恢复后与工作区逐字节相同）

| 变异 | 结果 | 证明的锁 |
|---|---|---|
| M-A：两处 `getSshTerminalSession(id, { scope })` → `{}` | **7 红 / 7 绿**（红的全是 ssh-exec，`cli/failed` TypeError） | P0-1 回归锁 |
| M-B：`execOutputText` 改成整屏直出（旧行为） | **5 红**（成功 / P0-2 / 无标记 / 纯函数 / 非零退出） | P0-2 回归锁 |
| M-C：`read` 越界改回「钉在末尾」 | **1 红**（越界重新定基） | P1-3 回归锁 |

### 4.3 放行条件（满足即可转 🟢，可进合并到 main 的集成门）

1. **C-1**：结束标记加前导换行（+ 去尾部空行），替身改成字节流建模，补 `printf no-newline` 与「无尾换行文件」两条用例。
2. **C-2**：README:110（及自测记录 §四.4）按实际行为改写，或在桥里提前拒收 `#`/`&` 结尾。
3. **C-3**：就「只有 END」这一支选一个口径（留空 / 保留并写明假设），让 README:108 的表述与实现一致。
4. P2-4（`stdoutComplete` 过 MCP 层）派给 `mcp-server` 卡，不在本卡。

> P0-2 / P0-1 的闭环不依赖上面任何一条：修 C-1…C-3 时请只动 `execMarkerCommand`/`execOutputText`/README/测试，别把已验证的标记区间机制重新设计。

### 4.4 复现命令（本次实际执行）

```sh
git rev-list --count main ^HEAD                 # 0
git show --stat b54b750                         # 6 文件
npm test                                        # 1019 / 1019 / 0，102553ms
node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs   # 14 / 14，~6.4s
# 对抗：Git Bash（提权）跑桥拼出的同一条线上字符串，录 16 种形态的原始输出与退出码
#   %TEMP%\reeval\battery.sh → out\<case>.raw / .exit / .wire
# 再用真桥 + 假 SSH 会话回放字节、真 execOutputText 裁剪：
#   node %TEMP%\reeval\probe.mjs ; node %TEMP%\reeval\probe2.mjs
# 变异：%TEMP%\reeval\mut\ 副本里改 → 跑 14 条 → 恢复（与工作区逐字节比对 true）
```

**未做的事**：没有改工作区任何代码、没有提交、没有 push、没有 rebase、没有 `git clean` / `git worktree prune|remove`。临时脚本与副本都在 `%TEMP%\reeval\`（沙箱不允许删工作区外文件，故留在临时目录），对仓库无影响。
