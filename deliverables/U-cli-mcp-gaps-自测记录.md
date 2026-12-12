# 自测记录 · U-cli-mcp-gaps（item 47：补 CLI / bridge 的三处 MCP 缺口）— 合并前收口版（C-1/C-2/C-3）

- 分支：`cli-gaps`，已 rebase 到提交时的 main `e2ded05`（上一轮 rebase 到 `b8ebce2`，本轮开始前 main 又前进 5 个提交，全部与 CLI/bridge 无关，无冲突）
- 待评对象：本记录所在 commit（`git log -1` 为准；本卡共两个提交：`feat` 主体 + 本轮 `fix` 收口）
- 本记录路径：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-gaps/deliverables/U-cli-mcp-gaps-自测记录.md`
- 对应报告：`deliverables/U-cli-mcp-gaps-评审报告.md`（🟡 → 返工）、`deliverables/U-cli-mcp-gaps-复评报告.md`（🟡、阻塞 0、收口 C-1/C-2/C-3）

## 一、结论与最终契约

复评点名的三件已在同一张卡里收口，都是小改、没有重新设计标记区间机制：

- **C-1（数据丢失）**：结束标记的 printf 改成 `printf '\n%s\n'`（与 `buildSentinelCommand` 的 `printf '\n%s%d__\n'` 同写法），命令输出**不以换行结尾**时 END 不再粘在最后一行；区间末尾因前导换行多出的那个空行被去掉，所以「有没有尾换行」不影响交付文本。测试替身从「行数组」改成**字节流**（追加原始字节、快照时才按 `\n` 切行、只留最后一屏），于是 `printf no-newline` / 无尾换行文件这两种形态可以被表达与锁住；替身还按**线上真实的 printf** 决定 END 前有没有换行，所以这条修复一旦回退，用例会红。
- **C-2（文档写反）**：README 的 `#`/`&` 那一条按真 bash 实测改写——sentinel 模式（远端没有 shell integration 的默认路径）下两者都以 `ssh/exec-timeout` 结束（`&` 更是 `&;` 语法错误、整行不执行），只有 shell-integration 模式才是 `stdoutComplete:false`。
- **C-3（口径不一致）**：`execOutputText` 去掉「只有 END 时返回 END 之前整屏」的分支；**标记不全一律 `stdout:""` + `stdoutComplete:false`**。取舍理由见 §三.3。

### 1. `ssh-exec`

```text
node scripts/serial-cli.mjs ssh-exec --session <sshSessionId> --command <cmd> [--timeout <ms>] [--dsh-session <id>]
```

- 入参裁决（与 `ssh_terminal` 的 exec 同口径）：命令必须**单行**（`[\r\n]` 直接拒）、**≤8000 字符**；`--timeout` 必须是毫秒正整数，默认 10000、上限 600000。以上违反 → `cli/validation-failed`。
- 发送形状（本轮之后，END 带前导换行）：

```text
printf '%s\n' "__DSH""_SSH_BEGIN_<token>__"; <cmd>; __dsh_rc=$?; printf '\n%s\n' "__DSH""_SSH_END_<token>__"; (exit $__dsh_rc)
```

  - 标记字面量拆引号书写：回显里拼不出连续标记，只有远端真的执行了 printf 才认。
  - 结束标记前导换行：命令最后一行不一定有 `\n`，没有它 END 会粘在该行尾部、整行等值判定落空、整段输出丢掉（C-1）。
  - `(exit $__dsh_rc)` 留在最后：sentinel 的 `$?` 与 OSC 133 D 码都是**用户命令**的退出码。
- 成功 JSON（`ok:true` 时命令行退出码 0）：

```json
{"ok":true,"action":"ssh-exec","sessionId":"ssh-exec-1","stdout":"Linux probe 6.1","stderr":"","stdoutComplete":true,"exitCode":0,"completion":"sentinel"}
```

| 字段 | 语义 |
|---|---|
| `stdout` | 本次 exec 两端标记之间的行（ANSI/OSC 已清）。输出有没有尾换行都等价（`a\n` 与 `a` 都交付 `a`）。屏幕放不下时会被截断 |
| `stdoutComplete` | **两端标记都出现在屏幕上**才 `true`；标记不全（缺 BEGIN 或 END）时 `false` 且 `stdout:""` —— 拿不到能证明的区间就留空，绝不交残渣（C-3） |
| `stderr` | 恒 `""`：交互式终端是合并流，stdout/stderr 在屏幕上已分不开 |
| `exitCode` | 远端退出码；非零**不是错误**（`ok:true` + `exitCode:N`），拿不到标记完成时可能为 `null`（此时 `completion:"prompt"`） |
| `completion` | 完成信号来源：`sentinel` / `shell-integration` / `prompt`（additive，适配层忽略） |

- `stdoutComplete` 一路带到 CLI 的 stdout JSON（用例逐条断言），MCP 层怎么呈现不属本卡。
- 错误形态（命令行退出码 1）：`cli/validation-failed`（缺 session / 空命令 / 多行 / 超长 / 非法 timeout）、`session/not-found`、`ssh/exec-timeout`（超时；`#`/`&` 结尾在 sentinel 模式也落到这里）、`ssh/disconnected`（断线）、`terminal/busy`（人类占用）、`ssh/screen-unavailable`（非终端会话）、`ssh/write-failed`（写前失败，含**命令守卫拦截**——`terminal-wait` 把非 busy 的写前异常压平成它）。
- 复用：租约、命令守卫、标记协议、超时、断线都在 `host/terminal-wait.js` 的 `execCommand`，桥只做裁决 + 包标记 + 裁屏幕 → 翻 JSON。守卫对 `ssh-exec` 仍然生效。

### 2. `open` 的三个打开参数

```text
node scripts/serial-cli.mjs open --port COM7 --baud 9600 [--data-bits 7] [--stop-bits 2] [--parity even]
```

- CLI 把三个 flag **转成数字**后进 RPC 载荷（`parity` 保持字符串）；不给就不发这三个键，桥与 serialport 用默认 → **8-N-1 不变**。
- 值域裁决在 Host：main 的 `parseSerialOpenOptions` 拒非数字/越界（实测 `--data-bits abc` 与 `9` 都返回 `session/validation-failed`，`service.open` 一次未被调用）。

### 3. `read` 的稳定游标

```text
node scripts/serial-cli.mjs read --session <id> [--limit 2000] [--cursor <绝对行号>]
```

```json
{"ok":true,"action":"read","sessionId":"serial-log-1","totalLines":7,"cursor":5,"nextCursor":7,"lines":[{"text":"L5"},{"text":"L6"}]}
```

- 游标是**当前缓冲内的绝对行号（0 起）**，不是字节偏移；`totalLines` 是当前缓冲行数。
- 窗口是最新 `limit` 行（默认 200、上限 5000），游标只决定从窗口内哪一行开始交付；`dropped` = 窗口起点 − cursor（**这次少给的行数**，与 `droppedLines` 不同义）。
- 越界（会话重开/缓冲清空）按最新窗口重新定基（与 MCP 适配层 `cursor <= total ? cursor : windowStart` 同义）。
- 不带 `--cursor` 时窗口与改前逐字相同；`cursor/nextCursor/dropped` 都是附加字段。

## 二、本轮验收逐条自测

| # | 项 | 自测方法 | 结果 |
|---|---|---|---|
| C-1 | 结束标记带前导换行 + 去掉尾部空行；替身改字节流；两种完成模式都拿到「无尾换行」输出 | 2 条新用例（`printf no-newline` / `cat no-newline.txt`，各跑 sentinel 与 shell-integration 两种替身），断言 `stdout` 完整且 `stdoutComplete:true`；纯函数用例补「有/无尾换行等价」两条断言 | 通过 |
| C-2 | README 的 `#`/`&` 描述与真实行为一致 | 按复评的真 bash 实测改写 README:110（sentinel 模式 `ssh/exec-timeout`；shell-integration 模式 `stdoutComplete:false`） | 通过 |
| C-3 | 标记不全（含只有 END）时 stdout 必须为空 | 删除 only-END 分支；纯函数用例用「旧行 + 只有 END」的构造屏幕断言 `{text:'', complete:false}` | 通过 |
| stdoutComplete 到 CLI | CLI JSON 带该字段 | 多条用例 `assert.equal(body.stdoutComplete, true/false)` | 通过 |
| 全量回归 | `npm test` | rebase 到 `e2ded05` 后全量 | **tests 1034 / pass 1034 / fail 0**，`duration_ms` 99228 |
| 单跑 | `node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs` | 16 条 | **16 / 16** |

## 三、本轮改法与红证

### 3.1 C-1：标记换行 + 字节流替身

```js
// host/serial-cli-bridge.js — execMarkerCommand
command: `printf '%s\\n' ${quoted(begin)}; ${command}; __dsh_rc=$?; printf '\\n%s\\n' ${quoted(end)}; (exit $__dsh_rc)`

// host/serial-cli-bridge.js — execOutputText
const region = lines.slice(beginAt + 1, endAt);
// 结束标记带前导换行：输出本来就以换行结尾时，区间末尾会多一个空行。去掉它，
// 「有没有尾换行」就不再影响交付的文本。
if (region.length > 0 && region[region.length - 1] === '') region.pop();
```

替身（`test/serial-cli-mcp-gaps.test.mjs` 的 `createExecTerminal`）改成字节流：

- `buffer` 追加原始字节；`screen()` 才 `split('\n')`、丢掉游标所在末尾空行、`slice(-rows)`；
- `behaviour().output` 是**字符串字节**（可以没有尾换行），不再是行数组；
- END 前是否换行**按线上真实的 printf 决定**：
  `const endHasLeadingNewline = /printf '(\\n)?%s\\n' "__DSH""_SSH_END_/.exec(wire)?.[1] === '\\n'`
  —— 替身若自己硬编一份，C-1 的修复与变异都测不到（复评 P2-3 说的保真度缺口）。

新增用例：

- `ssh-exec: 输出不以换行结尾（printf no-newline）时两种完成模式都拿到输出（C-1）`
- `ssh-exec: 读一个没有尾换行的文件同样完整交付，且不带屏幕残留（C-1）`

### 3.2 C-2：README 改写

`README.md:110` 原文「命令以 `#` 注释或 `&` 结尾时 …结果是 `stdoutComplete:false`」与 sentinel 模式的实际行为相反，改为：

> `#` 注释或 `&` 结尾的命令**不支持**（包装后的标记会连同命令一起被吞），而且两种完成模式的表现不同：远端没有 shell integration 时（默认的 sentinel 模式）以 `ssh/exec-timeout` 结束（`&` 更是 `&;` 语法错误、整行不执行），只有 shell-integration 模式才是 `stdoutComplete:false`。后台/交互式输入请改用 `ssh-write`。

### 3.3 C-3：只有 END 也留空

`execOutputText` 删掉 `beginAt < 0 && endAt >= 0` 分支后，只剩两条出口：两端标记都在 → 精确区间；否则 `{text:'', complete:false}`。

**为什么宁可空、也不「尽力给」END 之前的行**（协调人裁定，也是这条实现的依据）：

1. 屏幕上「BEGIN 被长输出滚出屏」与「BEGIN 从没打印出来」**长得一模一样**，桥无法区分；
2. 后者会把 END 之前的旧提示符 / 上一条命令的残渣当成本次输出（复评矩阵 #19 的构造屏幕），而这正是 P0-2 要消灭的形态；
3. `stdoutComplete` 只能表达「有没有拿到完整区间」。既然区间不完整，最诚实的交付就是「空 + 标记不完整」：不会把别人的输出说成本次输出，调用方也能立刻按 `stdoutComplete:false` 决定缩小命令重读。
   代价是「BEGIN 被滚出屏」时连尾部输出也拿不到——这属于屏幕尺寸限制，README 已写明输出长于屏幕会被截断。

### 3.4 变异红证（每条都先跑绿、改坏、再恢复；恢复后 16/16 绿）

| 变异 | 结果 | 证明的用例 |
|---|---|---|
| **M-C1a**：结束标记 printf 去掉前导换行（`printf '%s\n'`） | pass 14 / fail 2 | 两条 C-1 用例（两种完成模式各一次断言） |
| **M-C1b**：`execOutputText` 不丢弃区间末尾的空行 | pass 12 / fail 4 | 成功、P0-2、非零退出、纯函数「有尾换行」断言 |
| **M-C3**：恢复「只有 END 时返回 END 之前整屏」分支 | pass 15 / fail 1 | C-3 纯函数断言（`{text:'', complete:false}`） |
| 上一轮保留的 M1/M2/M3/M5/M6 | 见 §三.5 | open 透传 / read 越界 / P0-2 / 标记缺失 / P0-1 作用域 |

### 3.5 上一轮建议与变异表（上一轮实测，代码路径未变，本轮未复跑）

| 变异（上一轮 14 条用例时实测） | 结果 | 证明的用例 |
|---|---|---|
| M1：CLI 不转发 `dataBits/stopBits/parity` | pass 12 / fail 2 | open 透传、open 非法值拒收 |
| M2：`read` 越界游标钉在末尾 | pass 13 / fail 1 | read 越界重新定基 |
| M3：`execOutputText` 把开始标记之前的行算进 stdout | pass 10 / fail 4 | P0-2 / 成功 / 非零退出 / 纯函数 |
| M5：不包标记、直接交裸命令 | pass 11 / fail 3 | 成功 / P0-2 / 非零退出 |
| M6：`getSshTerminalSession` 漏传 `{ scope }` | pass 7 / fail 7 | 全部 ssh-exec（TypeError → cli/failed），锁 P0-1 |

本轮只重新跑了点名的 C-1/C-3 变异（§三.4）；上表是上一轮 `b54b750` 的实测记录，被测的代码路径本轮没有改动，绿数会因新增 2 条用例而变大，红的用例不变。

## 四、未覆盖项与已知限制

1. **stdout/stderr 不分流**：终端屏幕是合并流，`stderr` 恒 `""`；真分流要非 PTY 通道，当前没有。README 已写明。
2. **stdout 受屏幕大小限制**：区间在定长屏幕上，输出长于屏幕、或命令本身很长（回显占屏）时，BEGIN 会被滚出 → `stdout:""` + `stdoutComplete:false`（C-3 的取舍）。调用方看到 `false` 应缩小命令重读。
3. **非 POSIX 远端 shell**：wrapper 用 `printf` / `;` / `(exit $?)`，PowerShell 这类 shell 打不出标记 → `stdoutComplete:false`（不会给错内容），该能力本身不支持。README 已写明。
4. **`#` 注释 / `&` 后台结尾**：两种完成模式的后果不同（sentinel → `ssh/exec-timeout`；shell-integration → `stdoutComplete:false`），README 已按实测改写。
5. **终端宽度小于标记长度**（复评 P2-2）：标记约 38 字符，面板拖到 <40 列时 BEGIN 会折行 → 标记不命中 → 空 + false。安全但降级。**本轮未写进 README**：不在点名的三件内，避免扩大改动面；记在这里备查。
6. **人类抢占类结果**（`terminal/busy`、Ctrl+C → `ssh/exec-cancelled`）由 `test/ssh-terminal-wait-exec.test.mjs` 既有用例覆盖，本卡 CLI 侧没有重复覆盖。
7. **未在真 SSH 上跑过**：本卡不依赖真桌面端/真 SSH。复评已用真 bash（Git Bash）录制字节流做对抗矩阵，本轮 C-1 用这些形态的替身建模；真机上 `(exit $rc)` 与 OSC 133 D 码一致性留待集成验收。
8. **留给 `mcp-server` 卡**：①摘掉 `openSerial` 里「v0 尚未转发、实际按 8-N-1 打开」的注释与警告；②`execSsh` 转发 `stdoutComplete`（复评 P2-4：现在这个字段在 MCP 边界被丢掉，agent 看到「空输出 + exitCode 0」）；③`readSerial` 可选改用 CLI 的 `cursor/nextCursor/dropped`（不改也兼容）。

## 五、边界自查

```text
git diff --stat（本轮）
 host/serial-cli-bridge.js         | C-1 标记换行 + 去尾部空行 + C-3 删 only-END 分支
 test/serial-cli-mcp-gaps.test.mjs | 字节流替身 + 2 条 C-1 用例 + C-3 断言 + 红证
 README.md                         | C-2 的 #/& 描述 + 条数 1019 → 1034（rebase 后真实数字）
 deliverables/U-cli-mcp-gaps-自测记录.md | 本轮记录
```

只动 `host/serial-cli-bridge.js`、`test/serial-cli-mcp-gaps.test.mjs`、`README.md`、本记录；没改 `scripts/serial-cli.mjs`（本轮无需改）、没碰 `host/terminal-wait.js`、`host/ssh-tool.js`、装配与 Client；不 push、不合并、不做 worktree 整理。
