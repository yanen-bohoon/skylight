# 自测记录 · U-cli-mcp-gaps（item 47：补 CLI / bridge 的三处 MCP 缺口）— 复评修复版

- 分支：`cli-gaps`，**已 rebase 到当前 main `b8ebce2`**（原基线 `0331efc`，落后 26 个提交）
- 待评对象：本记录所在 commit（`git log -1` 为准）
- 本记录路径：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-gaps/deliverables/U-cli-mcp-gaps-自测记录.md`
- 对应评审报告：`deliverables/U-cli-mcp-gaps-评审报告.md`（🟡 有条件通过）

## 一、结论与最终契约

评审的两项必办与 README 订正都已落实，评审的 5 条建议逐条处理见 §三.4，P2 记录项见同一节。

- **P0-1（合并前置）**：已 rebase 到 main `b8ebce2`，冲突按 main 的新语义解（作用域在请求入口 `resolveScope` 一次解析、`open` 走 `parseSerialOpenOptions`、`write` 走 `decodeWriteData`、`close/read` 带 `{ scope }`），`ssh-exec` 取会话改成 `service.getSshTerminalSession(sessionId, { scope })`。测试替身现在**照 main 的 `requireScope` 行为对 undefined scope 抛 TypeError**，所以这条口径漏了测试就会红（§三.3 的 M6）。
- **P0-2（阻塞）**：stdout 改为**按本次 exec 自打的开始/结束标记裁出执行区间**，不再依赖回显行和 sentinel 行——那两条锚点只在 POSIX sentinel 完成模式下成立，shell-integration 完成模式下会把上一条残留 + 旧提示符 + 回显当 stdout。新增**真 CLI 子进程 + 真桥 + shell-integration 完成模式替身**的用例（替身不再恒返回 null）；新增 `stdoutComplete` 字段：标记不全时 `false`，且绝不把残渣当输出。
- **README**：`:101` 改为「转成数字后透传」并补齐 stderr 恒空、stdout 取自定长屏幕、`stdoutComplete`、timeout 默认/上限、单行命令、POSIX 限制、`#`/`&` 已知边界；`:409` 的测试条数按 rebase 后真实数字订正。

### 1. `ssh-exec`

```text
node scripts/serial-cli.mjs ssh-exec --session <sshSessionId> --command <cmd> [--timeout <ms>] [--dsh-session <id>]
```

- 入参裁决（与 `ssh_terminal` 的 exec 同口径）：命令必须**单行**（`[\r\n]` 直接拒）、**≤8000 字符**；`--timeout` 必须是毫秒正整数，默认 10000、上限 600000。以上违反 → `cli/validation-failed`。
- 发送形状：`printf '%s\n' "__DSH""_SSH_BEGIN_<token>__"; <cmd>; __dsh_rc=$?; printf '%s\n' "__DSH""_SSH_END_<token>__"; (exit $__dsh_rc)`，再由 `execCommand` 追加它自己的完成标记（sentinel 模式）或走 OSC 133 完成标记（shell-integration 模式）。
  - 标记字面量拆引号书写：回显里拼不出连续标记，所以只有远端真的执行了 printf 才认（不会被命令回显骗过）。
  - `(exit $__dsh_rc)` 留在最后：两种完成模式拿到的 `$?`/OSC 133 D 码都是**用户命令**的退出码，不是我们 printf 的 0。
- 成功 JSON（`ok:true` 时命令行退出码 0）：

```json
{"ok":true,"action":"ssh-exec","sessionId":"ssh-exec-1","stdout":"Linux probe 6.1","stderr":"","stdoutComplete":true,"exitCode":0,"completion":"sentinel"}
```

| 字段 | 语义 |
|---|---|
| `stdout` | 本次 exec 两端标记之间的行（ANSI/OSC 已清）。屏幕放不下时会被截断 |
| `stdoutComplete` | 两端标记都出现在屏幕上才 `true`；只有结束标记 → 屏幕上前半段被截掉（`stdout` 仍是能确认属于本次的部分）；只有开始标记或一个都没有 → `stdout:""`（**不交残渣**） |
| `stderr` | 恒 `""`：交互式终端是合并流，stdout/stderr 在屏幕上已分不开 |
| `exitCode` | 远端退出码；非零**不是错误**（`ok:true` + `exitCode:N`），拿不到标记完成时可能为 `null`（此时 `completion:"prompt"`） |
| `completion` | 完成信号来源：`sentinel` / `shell-integration` / `prompt`（additive，适配层忽略） |

- 错误形态（命令行退出码 1）：`cli/validation-failed`（缺 session / 空命令 / 多行 / 超长 / 非法 timeout）、`session/not-found`、`ssh/exec-timeout`（超时）、`ssh/disconnected`（断线）、`terminal/busy`（人类占用）、`ssh/screen-unavailable`（非终端会话）、`ssh/write-failed`（写前失败，含**命令守卫拦截**——`terminal-wait` 把非 busy 的写前异常压平成它，详见 §三.4 P2-1）。
- 复用：租约、命令守卫、标记协议、超时、断线都在 `host/terminal-wait.js` 的 `execCommand`，桥只做裁决 + 包标记 + 裁屏幕 → 翻 JSON。守卫对 `ssh-exec` 仍然生效（写路径同 `ssh_tool exec`）。

### 2. `open` 的三个打开参数

```text
node scripts/serial-cli.mjs open --port COM7 --baud 9600 [--data-bits 7] [--stop-bits 2] [--parity even]
```

- CLI 把三个 flag **转成数字**后进 RPC 载荷（`parity` 保持字符串）；不给就不发这三个键，桥与 serialport 用默认 → **8-N-1 不变**。
- 值域裁决在 Host：main 的 `parseSerialOpenOptions` 拒非数字/越界（实测 `--data-bits abc` 与 `9` 都返回 `session/validation-failed`，`service.open` 一次都没被调用），不再静默回落到 8-N-1（评审 P1-4）。

### 3. `read` 的稳定游标

```text
node scripts/serial-cli.mjs read --session <id> [--limit 2000] [--cursor <绝对行号>]
```

```json
{"ok":true,"action":"read","sessionId":"serial-log-1","totalLines":7,"cursor":5,"nextCursor":7,"lines":[{"text":"L5"},{"text":"L6"}]}
```

- 游标是**当前缓冲内的绝对行号（0 起）**，不是字节偏移；`totalLines` 是当前缓冲行数（既有字段口径）。
- 窗口仍是最新 `limit` 行（默认 200、上限 5000），游标只决定从窗口内哪一行开始交付；`dropped` = 窗口起点 − cursor（**这次少给的行数**，与快照累计溢出的 `droppedLines` 不同义）。
- 越界（`cursor > totalLines`，会话重开/缓冲清空）**按最新窗口重新定基**——与 MCP 适配层 `cursor <= total ? cursor : windowStart` 同义（评审 P1-3，已从「钉在末尾」改回）。
- 不带 `--cursor` 时窗口与改前逐字相同；`cursor/nextCursor/dropped` 都是附加字段。

## 二、验收标准逐条自测

| # | 验收标准 | 自测方法 | 结果 |
|---|---|---|---|
| 1 | ssh-exec 在 CLI 与 bridge 落地，覆盖成功/超时/非零退出/断线，argv/JSON 与适配层一致 | 14 条用例中 6 条（含 shell-integration 模式），真 CLI 子进程 | 通过 |
| 2 | open 三参数真透传，8-N-1 默认不变，有测试证明参数到达 | 3 条（透传 / 默认 / 非法值被 Host 拒收） | 通过 |
| 3 | read 稳定游标：兼容、续读、`dropped`、跨窗口 | 3 条（兼容 / 跨窗口续读 / 越界重新定基） | 通过 |
| 4 | `npm test` 全量绿，不依赖真桌面端 | `npm test`（rebase 后，两次：提交前与提交后各跑一次） | **tests 1019 / pass 1019 / fail 0**，`duration_ms` 实测 100615 / 109026 |
| 5 | 自测记录列明三件事最终契约与未覆盖项 | 本文件 §一 / §四 | 通过 |
| P0-1 | rebase 后 `getSshTerminalSession(..., { scope })` | 替身照 main 的 `requireScope` 抛 TypeError；M6 变异红证 | 通过 |
| P0-2 | stdout 在 shell-integration 模式不得含残留 | 真 CLI 用例 + `execOutputText` 纯函数用例；M3/M5 变异红证 | 通过 |

## 三、执行记录、修法与数字

### 3.1 rebase

```text
git rebase b8ebce2
CONFLICT (content): host/serial-cli-bridge.js   ← 只有 import 这一段
Auto-merging scripts/serial-cli.mjs             ← 干净
```

冲突解法（按 main 的新语义，没有任何一行把 main 的新能力改回去）：

- import 两边都留：main 的 `resolveScope` / `decodeWriteData` / `parseSerialOpenOptions` + 本卡的 `execCommand` / `sanitizeTerminalText`；
- 作用域：沿用 main 在 `handleRpc` 入口的 `const scope = resolveScope({ projectKey, dshSessionId })`，`ssh-exec` 取会话、`read` 取会话、`write/close/open/ssh-open/flash` 全部用这一份；
- `read` 游标补丁重放在 main 的 `service.getSession(payload.sessionId, { scope })` 版本上（没有把旧的 `getSession(id)` 带回来）；
- `open` 仍是 main 的 `parseSerialOpenOptions` 裁决 + `channel:'cli'` + 条件传 `projectKey/dshSessionId`，本卡只加 CLI 侧三个参数。

docs：rebase 前按指示删掉本 worktree 里未跟踪的本地 docs 拷贝，main 的 tracked `docs/*.md` 随之进来（`git ls-files docs` 现在有 `ARCHITECTURE.md`/`DETAIL.md`，`git check-ignore` 不再命中）；因此**这次不需要「本地补 docs」**，全量测试在没有环境补丁的情况下就是绿的。

### 3.2 P0-2 的修法与新增用例

旧实现（f8206a3）：开始锚 = 屏幕里含 `__DSH`/`_EXEC_`/`%s%d__` 碎片的行，结束锚 = `__DSH_EXEC_<token>_<code>__` 行。两条锚点都建立在 **sentinel 完成模式**上；shell-integration 模式既不打印 sentinel、回显里也没有碎片 → `start = 0`，整屏（上一条残留 + 旧提示符 + 回显）被当成 stdout。

新实现：**桥自己把命令包进标记区间**（`execMarkerCommand`），`execOutputText` 只认这两条标记行：

```text
printf '%s\n' "__DSH""_SSH_BEGIN_<token>__"; <cmd>; __dsh_rc=$?; printf '%s\n' "__DSH""_SSH_END_<token>__"; (exit $__dsh_rc)
```

- 与完成模式解耦：无论 `execCommand` 走 sentinel 还是 shell-integration，标记都是命令自己打的；完成信号仍由 `execCommand` 判。
- 拆引号写标记：回显拼不出连续标记，回显骗不过裁剪。
- `(exit $__dsh_rc)` 在最后：两种完成模式拿到的退出码都还是用户命令的（sentinel 的 `$?` 与 OSC 133 D 码都是最后一条命令的状态）。
- 标记不全时**不猜**（§一.1 的 `stdoutComplete` 语义）：只有结束标记 → 屏幕上前半段已被截掉；只有开始标记或都没有 → `stdout:""`。宁可标「不完整/没有」，也不把残渣交出去。
- 附带修掉 P1-1 与 P2-3：不再用宽碎片正则，也不再依赖 sentinel token 的字母表——标记按字符串精确比对。

新增/更新的用例（`test/serial-cli-mcp-gaps.test.mjs`，共 14 条）：

| # | 用例 | 覆盖 |
|---|---|---|
| 1 | ssh-exec 成功 + argv 形状（含标记与 `(exit …)`） | 契约 |
| 2 | **shell-integration 完成模式**：屏幕预置上一条残留 + 旧提示符，stdout 只有本次输出；同路非零退出带回 127 | **P0-2** |
| 3 | 标记一个都没打出来 → `stdout:""` + `stdoutComplete:false`，不交残渣 | **P0-2** |
| 4 | `execOutputText` 纯函数：区间裁剪 / 只有结束标记 / 无标记 / 输出自身含 `_EXEC_`·`__DSH`·`%s%d__` 照原样交付 | P0-2 / P1-1 |
| 5 | 非零退出 `ok:true` + `exitCode:127` | 契约 |
| 6 | 超时 `ssh/exec-timeout` | 稳定错误 |
| 7 | 断线 `ssh/disconnected` | 稳定错误 |
| 8 | 缺会话 / 空命令 / 多行命令 / 非法 timeout（0、-5、abc、700000） | P1-2 / P2-4 |
| 9 | open 三参数到达 `service.open`（7 / 2 / even） | 透传 |
| 10 | open 不给参数 → 三键 `undefined` | 8-N-1 兼容 |
| 11 | open 非数字/越界由 Host 拒收且 `service.open` 未被调用 | P1-4 |
| 12 | read 不带游标 = 尾部窗口 + `cursor/nextCursor` | 兼容 |
| 13 | read 跨窗口续读 + 出窗 `dropped=1` | 游标语义 |
| 14 | read 游标越界按最新窗口重新定基（非空缓冲，能暴露差异） | P1-3 |

替身的两项强化（都是评审点名的缺口）：

- `getShellIntegrationState()` 不再恒返回 `null`：`ssh-exec-si` 替身返回 `{ supported: true }` 并发 `command-finished` 帧，**不打印 sentinel 行**——就是 P0-2 的触发形态；
- `getSession` / `getSshTerminalSession` 照 main 的 `requireScope` 对 undefined scope 抛 TypeError，把 P0-1 锁成红灯。

### 3.3 变异红证（每条都先跑绿、改坏、再恢复）

| 变异 | 结果 | 证明的用例 |
|---|---|---|
| M1：CLI 不转发 `dataBits/stopBits/parity` | pass 12 / fail 2 | open 透传、open 非法值拒收 |
| M2：`read` 越界游标钉在末尾（旧行为） | pass 13 / fail 1 | read 越界重新定基 |
| M3：`execOutputText` 把开始标记之前的行也算进 stdout（等价于旧的「整屏」缺陷） | pass 10 / fail 4 | P0-2 用例、成功用例、纯函数用例 |
| M5：不包标记、直接把裸命令交给 `execCommand` | pass 11 / fail 3 | 成功、P0-2、非零退出 |
| M6：`getSshTerminalSession` 漏传 `{ scope }` | pass 7 / fail 7 | 全部 ssh-exec（TypeError → cli/failed），锁 P0-1 |

恢复后连跑 14/14 绿；全量 `npm test` 1019/1019。

### 3.4 评审建议逐条处理

| 编号 | 处理 | 说明 |
|---|---|---|
| P1-1 输出含 `__DSH`/`_EXEC_` 时截短 | **已修** | 改为按本次标记精确裁剪；新增「输出自身含这些碎片也照原样交付」断言 |
| P1-2 未沿用 exec 的单行/8000 字符裁决 | **已修** | 桥里加 `[\r\n]` 与 8000 上限，返回 `cli/validation-failed`；用例覆盖多行 |
| P1-3 `cursor > total` 与适配层相反 | **已修** | 改为重新定基到 `windowStart`；用例改成非空缓冲（旧用例因 total=0 掩盖差异） |
| P1-4 open 三参数缺值域裁决 | **已修（main 收口 + 用例锁住）** | rebase 后 `parseSerialOpenOptions` 拒 NaN/9；新增 CLI 级用例 |
| P1-5 README 三处不准 | **已修** | :103「转成数字后透传」；补 stderr 恒空 / stdout 定长屏幕 / `stdoutComplete` / timeout / 单行 / POSIX / `#`·`&` 边界；:409 条数 791 → 1019 |
| P2-1 守卫拦截被压平成 `ssh/write-failed` | **文档化，不改代码** | 这是 `host/terminal-wait.js` 的既有行为，与 `ssh_tool exec` 完全一致；该模块不在本卡允许改动面，改它会让两个面不一致。已在 §一.1 的错误表点名 `ssh/write-failed`（含守卫拦截） |
| P2-2 `dropped` 与 `droppedLines` 同名不同义 | **文档化** | README `read` 那一条已写明两者不同义；不改名（无消费方，改名要连带改文档且没有收益） |
| P2-3 标记正则与 sentinel token 字母表隐性耦合 | **已消除** | 不再用正则认标记 token，改成精确字符串比对（标记由桥自己生成） |
| P2-4 `--timeout` 静默回退 | **已修** | 非法值返回 `cli/validation-failed`（含 `null`：CLI 把非数字转成 NaN 后 JSON 里就是 null）；用例覆盖 0/-5/abc/700000 |
| P2-5 runCli 无超时保护 / 单跑需 `--test-isolation=none` | **已修** | `runCli` 加 30s 兜底 kill；测试文件顶部写明单跑必须加 `--test-isolation=none` 及原因 |
| 评审 §2.7「`execOutputText` 可挪去 L0」 | **不做** | 它裁的是 CLI 的 JSON 契约（`stdout`/`stdoutComplete`），不是终端通用文本；挪进 L0 会让核心认识驱动面的字段语义。本卡边界也只到 CLI/bridge/测试 |
| 评审 P0-2 备选②「让 execCommand 在 shell-integration 模式也打标记」 | **不采用** | 那要改 `host/terminal-wait.js`（本卡不允许），还会改变 `ssh_tool exec` 的屏幕输出与既有用例；桥侧包标记同样解决问题且不动共享模块 |
| 评审 §2.6 ⑤ 无「守卫拦住 ssh-exec」的 CLI 级用例 | **不做（交叉覆盖可接受）** | 守卫在 `SshTerminalSession.write` 之前抛，`ssh-exec` 与 `ssh_tool exec`、`ssh-write` 是同一条写路径，已有 `test/ssh-command-guard-session.test.mjs` 覆盖未命中字节；本卡再补一条只能测同一段代码 |
| 评审 §2.6 ④ 多行/超长命令无用例 | **多行已补**；超长未补 | 多行用例已加；8000 字符上限的边界没有单独用例（常量比较、无分支） |

## 四、未覆盖项与已知限制

1. **stdout/stderr 不分流**：终端屏幕本来就是合并流，`stderr` 恒为 `""`。真分流要非 PTY 通道（`ssh2` 独立 exec channel），当前没有，README 已写明。
2. **stdout 受屏幕大小限制**：裁剪区间在定长屏幕上，输出长于屏幕时前面的行会滚出 → `stdoutComplete:false` 且 stdout 只剩可见部分。这不是「完整输出」，调用方必须看 `stdoutComplete`。
3. **非 POSIX 远端 shell**：wrapper 用 `printf` / `;` / `(exit $?)`。POSIX 系（bash/zsh/dash/sh）没问题；远端是 PowerShell 这类 shell 时（即使有 shell integration）标记打不出来 → 返回 `stdoutComplete:false`（不会给错内容），但该能力本身不支持。README 已写明。
4. **`#` 注释 / `&` 后台结尾**：`buildSentinelCommand` 与本卡的标记都挂在行尾，会被注释或后台符吞掉；结果是 `stdoutComplete:false`。这是共享模块既有的写法，已写进 README 的已知边界。
5. **人类抢占类结果**（`terminal/busy`、Ctrl+C → `ssh/exec-cancelled`）由 `test/ssh-terminal-wait-exec.test.mjs` 既有用例覆盖，本卡 CLI 侧没有重复覆盖。
6. **`dropped` 的统计口径**：只表示「这次因窗口起点前移而少给的行数」，不是缓冲历史累计丢行（那个叫 `droppedLines`）。
7. **未在真 SSH 上跑过**：本卡不依赖真桌面端/真 SSH，替身按远端 PTY 的回显与两种完成标记建模；真机上 `(exit $rc)` 与 OSC 133 D 码的一致性留待集成验收。
8. **留给 `mcp-server` 卡**：摘掉 `openSerial` 里「v0 尚未转发、实际按 8-N-1 打开」的注释与警告（本卡已证明 `7/2/even` 到达 `service.open`）；`readSerial` 可以可选地改用 CLI 的 `cursor/nextCursor/dropped`（不改也兼容）；`execSsh` 不用改，但若要利用 `stdoutComplete`，需要在工具层决定怎么呈现「输出不完整」。

## 五、边界自查

```text
git diff --stat（相对 main）
 README.md                         | 参数口径订正 + 条数
 host/serial-cli-bridge.js         | rebase 冲突解 + ssh-exec + read 游标
 scripts/serial-cli.mjs            | 三处 flag 透传
 test/serial-cli-mcp-gaps.test.mjs | 14 条用例
 deliverables/*.md                 | 自测记录（+ 评审报告）
```

没有改 `host/terminal-wait.js`、`host/ssh-tool.js`、插件装配、Client 一侧；没有削弱结构守卫；不 push、不合并、不做 worktree 整理。
