# 定点确认 · U-cli-mcp-gaps（item 47）：C-1 / C-2 / C-3 收口

- 评审人：严过关（复评的定点确认）
- 对象：分支 `cli-gaps`，收口提交 **`7e4c58a`**（已 rebase 到 main `e2ded05`）
- 上一轮：`deliverables/U-cli-mcp-gaps-复评报告.md`（🟡、阻塞 0、待收口 C-1/C-2/C-3）
- 本轮只核这三件 + 回归数字，不重开全文评审。
- 方式：只读。未改工作区代码、未提交、未 push；未执行 `git worktree prune/remove`、`git clean`。变异在 `%TEMP%\cli-gaps-verify` 副本里做，跑完从原始快照恢复，逐字节相同已复核。本机没有 POSIX shell（无 Git Bash / WSL / Docker），真 bash 侧本轮核不了，见 §四。
- 本文件路径：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/cli-gaps/deliverables/U-cli-mcp-gaps-定点确认.md`

---

## 一、结论：🟢 通过（可进合并门）

三件都按上一轮点名的口径收口，没有借机重写标记机制，也没有把 `execOutputText` 的职能扩到别处。三件逐条都有我自己的复核证据（变异红证、独立探针、代码走查），不是只看他们的用例绿灯。

| 项 | 结论 | 关键证据 |
|---|---|---|
| C-1 无尾换行丢整段 stdout | ✅ 已修 | 结束标记改 `printf '\n%s\n'`（bridge:308）；区间末尾空行去掉（bridge:343）；替身改成字节流且 END 前换行由线上真实 printf 决定；**M-C1a 我自己复跑 = 16 中 2 红**、**M-C1b = 4 红**，恢复后逐字节一致 |
| C-2 README 的 `#`/`&` 写反 | ✅ 与真 bash 一致（本轮未实跑真 bash） | README:110 现文案 = `#`/`&` 都不支持；sentinel 模式 → `ssh/exec-timeout`，`&` 是 `&;` 语法错误、整行不执行；只有 shell-integration 模式才 `stdoutComplete:false`。代码走查证实模式选择与完成信号（§2.2） |
| C-3「只有 END」分支 | ✅ 已按口径收口 | 分支已删，`execOutputText` 只剩两条出口（bridge:339-346）；构造屏幕用例锁住（测试 :365）；自测记录 §3.3 写了三条「选空」的理由与代价 |
| 回归 / 卫生 / rebase | ✅ | `npm test` **1034 / pass 1034 / fail 0**；单跑新文件 **16/16**；`main ^HEAD` = 0；`7e4c58a` 只含 5 个允许文件；无远端分支、未 push |

**没有发现这三件引入的新问题。** 记录项见 §三（均不阻塞）。

> 与上一版草稿的差别：本文件是我这一轮**逐条重核后重写**的。上一版草稿里「真 bash 19 种形态」那组证据在本机复现不了（没有 bash），已降级为「沿用上一轮、本轮不可复验」并在 §四 标明；其余我复核过的数字与它一致。

---

## 二、三件逐条

### 2.1 C-1：结束标记换行 + 区间末尾空行 + 字节流替身

**实现**（`host/serial-cli-bridge.js`）：

```text
:308  command: `printf '%s\\n' ${quoted(begin)}; ${command}; __dsh_rc=$?; printf '\\n%s\\n' ${quoted(end)}; (exit $__dsh_rc)`
:340  const region = lines.slice(beginAt + 1, endAt);
:343  if (region.length > 0 && region[region.length - 1] === '') region.pop();
```

- 前导换行与 `buildSentinelCommand` 的 `printf '\n%s%d__\n'` 同一写法，正是上一轮提议的那一行。
- `region.pop()` 解决另一半：前导换行会让「本以换行结尾的输出」在区间里多出一个空行，去掉后有无尾换行交付等价。
- 注释（bridge:288-291）写清了为什么必须带前导换行，后人不会误删。

**替身是字节流**（`test/serial-cli-mcp-gaps.test.mjs`）：

- `buffer`（:122）是原始字节串；只有 `screen()`/`getScreenSnapshot` 才 `split('\n')`、丢掉游标所在末尾空行、`slice(-rows)` 只留一屏（:132-138）。
- 输出直接 `double.buffer += outcome.output ?? ''`（:161），可以**不以换行结尾**——按行建模的旧替身根本写不出这种形态，这就是上一轮漏掉 C-1 的机制原因，现已消除。
- 关键一行：END 前是否换行**由线上真实 printf 决定**，`/printf '(\\n)?%s\\n' "__DSH""_SSH_END_/` 命中 `\n` 才补换行（:166-168）。替身没有硬编一份，所以 M-C1a 能红。

**两条新用例真实有效**（我读了断言，并靠变异验证它们不是空转）：

- `输出不以换行结尾（printf no-newline）时两种完成模式都拿到输出（C-1）`：对**所有**会话（sentinel 与 shell-integration 各一）断言 `stdout === 'no-newline'`、`stdoutComplete === true`、`exitCode === 0`。
- `读一个没有尾换行的文件同样完整交付，且不带屏幕残留（C-1）`：先铺 `prelude`（上一条残留），再断言 `stdout === 'file-content'`、`stdoutComplete === true`，即同时锁「不丢输出」与「不掺残渣」。
- 两条都在 M-C1a 下变红，说明它们真正锚在「END 前有没有换行」这件事上。

**变异（我自己在 `%TEMP%` 副本里复跑，跑完恢复）**：

| 变异 | 做法 | 结果 | 红的用例 |
|---|---|---|---|
| **M-C1a** | 结束标记改回 `printf '%s\n'`（去掉前导换行） | **14 pass / 2 fail** | 上面两条 C-1 用例 |
| **M-C1b** | 删掉 `region.pop()` 那一行 | **12 pass / 4 fail** | 成功、P0-2、非零退出、纯函数「有尾换行」断言 |
| **M-C3** | 恢复「只有 END 返回 END 之前整屏」分支 | **15 pass / 1 fail** | C-3 纯函数断言 |

三个数字与自测记录 §3.4 的 14/2、12/4、15/1 完全一致，红在哪些用例也一致。每次恢复后 `serial-cli-bridge.js` 的 SHA256 与原始快照相同（`31D57825…CA0D`），也与工作区相同。

**独立探针**（直接 import 工作区的 `execOutputText`，用例表之外的形态也覆盖）：

```text
no trailing newline              -> {"text":"no-newline","complete":true}
trailing newline                 -> {"text":"no-newline","complete":true}   ← 有无尾换行等价
empty output (adjacent markers)  -> {"text":"","complete":true}            ← 空输出仍能与「拿不到」区分
only END                         -> {"text":"","complete":false}
only BEGIN                       -> {"text":"","complete":false}
no markers                       -> {"text":"","complete":false}
END before BEGIN                 -> {"text":"","complete":false}
multi-line body                  -> {"text":"a\nb","complete":true}
trailing spaces kept             -> {"text":"a  ","complete":true}          ← 空格没被 trim
two trailing newlines            -> {"text":"a\n","complete":true}          ← 见 §三.1
```

### 2.2 C-2：README 的 `#` / `&`

README:110 现文案（逐句核对过）：

- `#`/`&` 结尾的命令**不支持**，包装后标记会连同命令一起被吞；
- 远端**没有** shell integration（默认 sentinel 模式）：以 `ssh/exec-timeout` 结束；`&` 更是 `&;` 语法错误、整行不执行；
- **只有** shell-integration 模式才是 `stdoutComplete:false`。

**与真 bash 一致性的核法**（本轮受限，说清楚）：

- 「为什么 `&` 会变成 `&;`」在代码里可复核：`buildSentinelCommand` 在命令后追加 `; printf '\n%s%d__\n'`，包装串是 `… &; __dsh_rc=$?; printf …`，`&;` 是 bash 的语法错误——这与 README 的描述一致。
- 「为什么 sentinel 模式以 `ssh/exec-timeout` 收尾」在代码里可复核：`host/terminal-wait.js:491-498` 只有在 `shell?.supported === true` 时才走 shell-integration，否则显式追加 sentinel；完成判定 `:632-635` 只认 sentinel 行，`:727` 超时抛 `ssh/exec-timeout`。标记被注释/语法错误吞掉 → 永远等不到 sentinel → 超时。
- 「为什么 SI 模式反而是 `stdoutComplete:false`」也可复核：`:692-697` 收到 `command-finished` 就完成（`:701-702` 的 `command-start` + 后随 `prompt-start` 亦然），**不看屏幕**；随后桥在 `execOutputText` 拿到残缺屏幕 → 标记不全 → 空 + false。这正是记录 §3.3/P0-2 描述的那条路径。
- **限制**：本机没有 POSIX shell（`C:\Program Files\Git` 不存在、`wsl.exe` 报 `E_ACCESSDENIED`/未安装、无 `docker`），**本轮无法实跑真 bash**。README 的三条断言我是靠「包装串形态 + 模式选择 + 完成判定」推导核对，未与真 shell 实测再对一遍。这与上一轮的判据同源（上一轮已实测），且本轮 README 只改了文案、没动代码路径，所以我判 C-2 收口；若合并门要求「文档事实必须有本轮实测」，请在有 Git Bash 的机器上补一次 §2.2 的三条探针。

README:108 同步改成「两端标记都出现在屏幕上才 `stdoutComplete:true`；标记不全 → `stdout:""` + false」，与 C-3 的实现在同一口径，没有留下与代码相左的旧说法（同节内三处 `stdoutComplete` 描述已一致，README:105/108/110）。

### 2.3 C-3：标记不全一律留空

- **代码**：`execOutputText` 现在只有两条出口——`beginAt >= 0 && endAt > beginAt` → 区间（去末尾空行）；否则 `{ text: '', complete: false }`（bridge:339-346）。我在 `host/*.js` 全量搜了 `beginAt < 0`、`endAt >= 0`、`只有结束标记`、`only-END`，**零残留**，没有半删的分支或过时注释。
- **构造屏幕用例**：测试 :365 起，屏幕是 `['stale prompt', 'stale output', '__DSH_SSH_END_t1__', 'dev@buildbox:~$ ']`，断言 `{text:'', complete:false}`——正好是「上一条残留 + 只有 END」这个最危险的形态。同用例还锁住：无标记 → 空 + false、`null` 屏幕 → 空 + false、正常区间 → 精确 + true、无尾换行/有尾换行两形态等价、输出里含 `_EXEC_`/`__DSH` 碎片照原样交付。
- **选空的理由写进了记录**：自测记录 §3.3 给了三条——①屏幕上看不出「BEGIN 被滚出」与「BEGIN 从未打印」；②后者会把旧提示符/残渣当本次输出，正是 P0-2 要消灭的形态；③`stdoutComplete` 只能表达「有没有拿到完整区间」，所以空 + false 是最诚实的交付。并写明代价「BEGIN 被滚出时连尾部也拿不到」，README 与记录 §四.2 都给了「看到 false 就缩小命令重读」的处置。
- **红证**：M-C3 恢复旧分支后恰好只有这条纯函数用例变红（15/1），说明它真的锚在 C-3 的裁量上。

### 2.4 不扩大：只记录不阻塞（非三件引入）

- 记录 §五 的改动面清单写「只动 4 个文件」，但 `7e4c58a` 实际含 5 个文件——多出来的是 `deliverables/U-cli-mcp-gaps-复评报告.md`（上一轮交付件，被本提交一并入库）。内容我抽查过，结论与 C-1/C-3 段落未被改动；只是清单漏记。建议下次补一句「另含上一轮复评报告入库」，不阻塞。
- 上一轮挂账的 P2-2（窄终端折行）、P2-4（`stdoutComplete` 未过 MCP 层）不在本轮三件内，未复核，不阻塞。
- §三.1 的「尾随空行少一个」是 C-1 收口的已知最小偏差，属本件引入的边界，但只影响尾随空白、不影响任何内容行，判**不阻塞**。

---

## 三、记录项（不阻塞）

1. **尾随空行最小偏差（C-1 引入，判定不阻塞）**：`printf 'a\n\n'`（输出以两个换行结尾）现在交付 `"a\n"`，而 `printf 'a\n'` 交付 `"a"`——`region.pop()` 无条件去掉区间末尾空行，吃掉「输出自身以一个空行结尾」时的那一个。实测探针 `two trailing newlines -> {"text":"a\n"}` 证实。影响面仅尾随空白，不影响任何内容行，也不影响「有无尾换行等价」这条主诉求。若要更精确，可改成只去掉「前导换行带来的那一个」（例如按 `endAt - 1` 是否为空判断），但**不建议在本轮为此再动**。
2. **自测记录的措辞**：§五 改动面清单写 4 个文件，实际 5 个（见 §2.4），仅记录。
3. **上一轮 P2-2 / P2-4 仍挂账**，按约定不属本轮。

---

## 四、回归与卫生事实（我自己实跑）

```text
npm test                                                          → tests 1034 / pass 1034 / fail 0 / duration_ms 101831
node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs → tests 16 / pass 16 / fail 0 / duration_ms 7156
git rev-list --count main ^HEAD                                    → 0   （已与 main e2ded05 齐平）
git rev-list --count HEAD ^main                                    → 2   （681741b feat + 7e4c58a fix）
git show --stat 7e4c58a                                            → 5 个文件：
    README.md / deliverables/U-cli-mcp-gaps-复评报告.md /
    deliverables/U-cli-mcp-gaps-自测记录.md / host/serial-cli-bridge.js /
    test/serial-cli-mcp-gaps.test.mjs
git branch -r --list "*cli-gaps*"                                  → 空（无远端分支，未 push）
git rev-parse --abbrev-ref '@{u}'                                  → fatal: no upstream configured
git status --porcelain                                             → 只有本文件（确认后新增的未跟踪文件）
git diff --stat                                                    → 空（工作区未改任何被跟踪文件）
```

- **只读复核**：四个被允许的文件（README / bridge / 测试 / 自测记录）与 HEAD 一致，SHA256 与 `%TEMP%` 副本逐一比对相同；未改 `scripts/serial-cli.mjs`、`host/terminal-wait.js`、`host/ssh-tool.js`。
- **用例数算术**：`git diff --numstat main..HEAD -- test/` 只有 `test/serial-cli-mcp-gaps.test.mjs`（+620 行，删 0）；main 自带 1018 + 本文件 16 = **1034**，与 `npm test` 实跑一致。
- **变异副本**：`%TEMP%\cli-gaps-verify`（工作区外），跑完从 `bridge.orig.js` 恢复，`temp == orig == workspace` 三方 SHA256 均 `31D57825…CA0D`；未在工作区留下任何临时文件（中途放到工作区里的两个 helper 已移出，`git status` 已复核）。
- **本机能力限制（如实记录）**：无 Git Bash / WSL / Docker，**本轮未实跑真 bash**。C-1 的线上正确性由「与 `buildSentinelCommand` 同写法 + 字节流替身 + 变异红证 + 独立探针」支撑；C-2 由代码走查支撑。真机（真 SSH / 真 bash）的 `(exit $rc)` 与 OSC 133 D 码一致性仍留集成验收（与自测记录 §四.7 同口径）。

---

## 五、放行结论

**🟢 通过：C-1 / C-2 / C-3 均已按上一轮口径收口，三件的红证我都自己复跑且成立（14/2、12/4、15/1），恢复后逐字节一致；回归 1034/1034/0，rebase 与卫生事实干净——可进合并门。**

合并时两点提醒：

1. 本卡是两个提交（`681741b` feat + `7e4c58a` fix），**按整卡合入**，别只挑其中一个。
2. C-2 的「真 bash 实测」本轮在本机复验不了（无 POSIX shell），我是靠代码走查确认文案与实现一致；若集成门要求文档事实本轮实测，请在有 Git Bash 的机器上补跑 §2.2 的三条探针。
