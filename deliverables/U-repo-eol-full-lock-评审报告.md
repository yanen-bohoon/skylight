# U-repo-eol-full-lock · 评审报告

- 评审人：代码评审 苟德拜（Orca worker，task `task_64f530a043e2`）
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/repo-full-lock`（分支 `repo-full-lock`，HEAD = `470ffee`，改动**未提交**）
- 基线：`main` @ `470ffee`
- 评审对象：`.gitattributes`（+15/−9）、`test/encoding.test.mjs`（+117/−…）、`README.md`（+2/−1）；`git diff --stat`：3 files, 112 insertions, 23 deletions
- 只审不改：本报告作者**没有**改任何交付文件；所有变异都按原始字节还原并复核 sha256（见 §2.3）

---

## 1. 结论

**退回（1 条阻断）**。

技术主体是成立的、可复核的：**181/181 个被跟踪文件全覆盖（179 文本 `text=set + eol=lf`、2 张 png `text/diff=unset`，零例外）**；`icon.svg` 判文本站得住；`*.png binary` 只命中 2 张、`-merge` 无副作用；**「不上 `* text=auto`」的决策我复现了全部关键数字，结论成立**；守卫 6 条用例质量合格且**确实读的是索引层**（在 5 个 CRLF 工作副本上不会误报，已经实测）；10 组变异我重做了 6 组 + 补了 2 组新变异，全部该红则红、该绿则绿；全量回归 `749/746/3` 与基线 `747/744/3` 的失败**同名同数**；构建后 `git status` 只剩这 3 个文件；四个工作副本互不污染。

**阻断只有 1 条，而且在文档里**：`README.md:252` 给 owner 的「重新检出」命令（`git checkout -- <文件>`）**不会生效**，同一句里的「`git diff` 会出现整文件噪声」也与实测不符。这条是本次改动的**唯一行动项说明**，照做会「什么都没发生」，所以必须改掉一行再合。

---

## 2. 问题清单

### 2.1 阻断（1 条）

#### B1. `README.md:252`：推荐的第一种「重新检出」命令实测无效；所述后果也不成立

**原文**（`README.md:252`，本卡新增行）：

> `.gitattributes` 的改动只对**下一次检出**生效：已经存在的旧工作副本不会被自动改写，每台机器/每个工作区要重新检出一次（`git checkout -- <文件>`，或删掉文件再 checkout）才拿到 LF 工作副本。工作副本还停在 CRLF 时守卫不会红（它读的是仓库里存的那份），但 `git diff` 会出现整文件噪声。

**问题 A（命令不生效）**：`git checkout -- <文件>` 不会重写内容「等价」的文件，只删不加。在隔离重建仓里，把属性从半锁切到全锁（工作副本仍是 5 个 CRLF）后逐条实测：

| 写法 | 结果（`package.json` 的 CR 数） | 是否重写 |
|---|---|---|
| `git checkout -- package.json` | 57 → **57** | **否** |
| `git checkout -f -- package-lock.json` | 785 → **785** | **否** |
| `git restore -- .gitignore` | 35 → **35** | **否** |
| `git checkout-index -f -- package.json`（stat 新鲜时） | 57 → **57** | **否** |
| **删掉文件再 `git checkout -- <file>`** | 3 → **0** | **是** |
| **删掉文件再 `git checkout -- <file>`（`icon.svg`）** | 607 字节 → **601 字节** | **是** |

原因：索引里是 LF、工作副本是 CRLF，经 `eol=lf`/`autocrlf` 归一化后两者等价，git 认为「不用重写」；`-f` 只强制覆盖「已存在且需要写」的条目，不改变这个判断。开发者自己的自测记录 §7.1 也观察到「`git checkout -f -- .` 不会重写、必须先把文件删掉」，**README 与自己记录矛盾，记录是对的**。

**问题 B（后果描述不成立）**：同一句说「工作副本还停在 CRLF … 但 `git diff` 会出现整文件噪声」。实测（隔离仓，全锁属性 + 5 个 CRLF 工作副本）：

```
state: w/crlf=5
git status --short: []
git diff --stat: []
git diff --numstat: []
git diff-index HEAD: []
```

`git diff`/`git status` 在 CRLF 工作副本上是**干净的**（差异对过滤器归一化后为零），不会出整文件噪声。噪声只在历史上索引里存了 CRLF、或拿脚本写出的字节与工作副本直接比对时才会出现。这里把旧症状当成了新后果。

**修复（一行）**：把括号里的第一种命令删掉、只留删文件再检出（或直接引用自测记录 §7.1 那一行），并把「但 `git diff` 会出现整文件噪声」改成它的真实后果（工作副本仍是 CRLF；守卫不会红；`npm publish` 一类按字节读取工作副本的工具拿到的仍是 CRLF）。改完这条，其余可原样合。

---

### 2.2 建议（不改也能合，但建议记一下）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| S1 | `test/encoding.test.mjs:163`（`isBinary`）、`:200` | 分类只用「前 8000 字节含 NUL」这一个二元判据，与 git 的嗅探同口径，**没有逃生口**：将来若有一个真二进制但不含 NUL（某些字体/私有格式），标 `*.xxx binary` 后用例会**永久红**，而报文给的建议「补一条 text eol=lf」会把该文件真改坏。当前仓库 2 个二进制都含 NUL，所以现在不触发。 | 加一张显式豁免表（如 `const FORCE_BINARY = [...]`，命中即要求 `binary`），或在报文尾巴加一句「若确为二进制且含 NUL 之外的特征，登记到豁免表」。 |
| S2 | `test/encoding.test.mjs:78`（`isBinary`→`readBytes`）、`:199` | 被跟踪但**工作副本不存在**的文件（staged delete、或 fresh clone 未检出）会让 `readFileSync` 抛 `ENOENT`，失败信息是裸异常，不是「文件不在工作副本」这种可读报文。当前不触发。 | `try/catch` 给一句明确报文，或按 `git ls-files --error-unmatch`/索引状态先跳过。 |
| S3 | 自测记录 §7.1 / README:252 | 「删文件再 checkout」会**静默丢掉**这 5 个文件上的未提交改动（`package.json` 尤其容易被本地改过）。 | 在操作步骤前加一句：先 `git status --short` 确认这 5 个文件干净（或先 commit/stash）。 |
| S4 | 自测记录 §3.2 表格 G 行 | 「把 png 标成 text」的字节数**方向复现不了**：记录写 57 353→57 524、81 290→81 567（变大），我实测 57 353→**57 350**、81 290→**81 288**（变小）。结论一致（PNG 被改坏、两文件都进入内容变更），但数字取决于重建仓当时索引里 blob 的形态（LF 还是已含 CRLF），不是普适常量。 | 注明「字节数取决于当时索引里的形态，关键是内容变更 2 个文件、PNG 失效」，避免复核者把方向不同误判成翻车。 |
| S5 | `README.md:253`（**本卡未改**，可选） | 第一条「① 行尾（工作副本是 CRLF，`git diff` 出现整文件噪声）」也是同一类旧症状描述；`client.js` 工作副本 CRLF 时 `git status`/`git diff` 同样干净。 | 属于既有文案，可留待下一张卡；若顺手改，注意别碰业务代码。 |

### 2.3 一条「记录但无问题」的核实项：`*.png binary` 的 `-merge`

`git check-attr -a -- docs/guard-blocked.png` 实测：`binary: set`、`text: unset`、`diff: unset`、`merge: unset` —— 宏确实顺带设了 `-merge`（git 2.54.0.windows.1）。

`-merge` 的副作用我做了对照实验（隔离仓，两分支同改一张 png 后 merge）：

| 属性 | merge 输出 | 冲突状态 | 工作副本保留 |
|---|---|---|---|
| `*.png binary`（-merge） | `warning: Cannot merge binary files` + `CONFLICT (content)` | `UU` | HEAD 版本 |
| 不加 png 规则（自动嗅探为二进制） | `warning: Cannot merge binary files` + `CONFLICT (content)` | `UU` | HEAD 版本 |

**两者行为完全同构**：`-merge` 在这条路径上等于「保留 HEAD 版本 + 留在冲突态」，**不会静默吞掉别人的改动**。本卡之前 png 本来就按自动嗅探走二进制分支，因此没有行为回归。

---

## 3. 复核记录（实跑命令 + 输出摘要）

### 3.1 要点 1：覆盖率 181/181

```sh
git ls-files | wc -l                                     # 181
git ls-files --eol                                        # 179 i/lf + 2 i/-text
git check-attr text eol diff -- <181 个路径>              # 543 条记录（181×3，无缺失）
```

自重算（脚本逐条比对 `text`/`eol`/`diff`）：

- **`text` 未设或被设成 lf 以外/`eol` 不是 lf 的被跟踪文本文件：0 个**；
- 2 张 png：`text=unset`、`diff=unset`、`merge=unset`（`docs/guard-blocked.png`、`docs/input-colors.png`）；
- 按用例自己的判据（前 8000 字节含 NUL）复算：**181 = 179 文本 + 2 二进制 + 0 空文件**，与开发自述一致。

### 3.2 要点 2：`icon.svg` 判文本成立

| 证据 | 实测 |
|---|---|
| 字节 | 607 字节（工作副本 CRLF），`NUL=0`，`CR=6`、`LF=6`（全成对） |
| 编码 | 严格 UTF-8（`UTF8Encoding(throwOnInvalidBytes)`）解码通过 |
| 内容 | 合法 XML：`<svg xmlns=…><rect …/><path …/></svg>`，6 行 |
| 仓库里那份 | blob 601 字节（= 607 − 6 个 CR），即**索引本来存的就是 LF**，`text eol=lf` 只是让工作副本回到 601 字节 |
| 安全性 | 删文件再检出后实测 **601 字节、CR=0** ——行尾转换不改动任何非行尾字节 |
| 角色 | `package.json` 的 `exports["./icon"]` 与 `test/manifest.test.mjs:102` 都按文本读它（`startsWith('<svg')`） |

**结论：按文本处理站得住。** 反方向（`*.svg binary`）我重做了变异 M6：用例 4 红并指名 `icon.svg: text=unset`，且「真文本被标二进制 = 让评审看不见改动」的代价确实存在。**不建议改成二进制。**

### 3.3 要点 3：`*.png` 范围

- 仓库里 png **只有 2 张**：`git ls-files '*.png'` = 2 条；工作副本全递归也只有这 2 张；`binary` 判据（前 8000 字节含 NUL）命中的**也恰好只有这 2 个文件**（没有别的二进制混在文本里）。
- 未来新增 png：`*.png` 无斜杠 → 任意层级匹配。用不存在路径验证：`git check-attr text diff merge -- newdir/deep/photo.png` → `text: unset`、`diff: unset`、`merge: unset`，**自动归为二进制，不会误伤也不会误放行**（新 png 是否「该不该入库」不是属性的事）。
- 反向（真文本起 `.png` 名）概率可忽略；`binary` 宏在 git 2.54 上 = `-text -diff -merge`，`-merge` 副作用见 §2.3，**无回归**。

### 3.4 要点 4：「不上 `* text=auto`」——数字复现，决策成立

隔离重建仓（`%TEMP%\rev-eol\rebuild`：按 `git ls-files` 复制 181 个工作副本原始字节 → `git init` → `git add -A` → commit；**保真度**：`git ls-files -s` 与真仓 181 条里 **178 条逐行同 blob**，差异 3 条正好是本卡改的 3 个文件）。每个变体：先提交属性文件本身，再 `git add --renormalize .`，用 `git diff-index --cached --numstat HEAD` 数 staged、用 `--ignore-cr-at-eol` 分离纯行尾/内容变更，最后**删掉全部被跟踪文件再 `git checkout -f -- .`** 数 `w/crlf`。

| 变体 | staged | 内容变更 | 重新检出后仍 CRLF |
|---|---|---|---|
| A：现状 6 条规则（半锁） | 0 | 0 | **5** |
| B：逐条钉 7 个（本卡） | 0 | 0 | **0** |
| C：B + `* text=auto` | 0 | 0 | 0 |
| E：6 条 + `* text=auto`（只上通配） | 0 | 0 | **5 ← 达标不了** |
| F：6 条 + `* text=auto eol=lf` | 0 | 0 | 0 |
| G：B 但 `*.png text eol=lf` | **2** | **2** | 0（PNG 已被改坏） |

**结论：开发的三个硬结论全部复现——裸 `* text=auto` 留下同样的 5 个 CRLF；`* text=auto eol=lf` 与逐条钉在 staged/内容变更/需重检出文件数三项上等价；把 png 标成文本会真改坏 2 个文件。**

再看「未来新增文件哪个更安全」：

- 上通配（`* text=auto eol=lf`）：新文本类型自动归一化（省事），但**新的二进制类型要靠 git 嗅探**——前 8000 字节没有 NUL 的二进制会被静默当文本归一化，**静默改坏**，没有任何告警。
- 逐条钉 + 守卫：新文本类型不钉 → `npm test` **立刻红并指名文件**；新二进制没打标 → 也红（我用含 NUL 的 `test/data.bin` 验证：`test/data.bin: 二进制没标 binary`）。**失败方向是「响」而不是「静默坏」**，决策留在人手里。

**「不上通配」成立**，而且这个门是双向的：M4（加裸 `* text=auto` 兜底）实测绿、M5（用 `* text=auto eol=lf` 代替逐条钉）实测红。

### 3.5 要点 5：守卫质量

**6 条用例各守什么**（`node --test test/encoding.test.mjs` → 6/6 绿，**全绿发生在「5 个工作副本仍是 CRLF」的真实工作区上**）：

1. `client.js` 工作副本无 BOM / 无 NUL / 无 CRLF / **无孤立 CR**（新增断言，`encoding.test.mjs:99-109`）；
2. 会被内联的源文件无 BOM（既有）；
3. 8 个样本文件的 `text=set + eol=lf`（既有）；
4. **`每个被跟踪文本文件都被钉住…`（新）**：`git ls-files -z` 一次拿 181 条 + `git check-attr -z text eol diff -- <181>` 一次拿 543 条，按字节自分类后逐条断言（`:157-186`）；
5. **`被跟踪的文本文件在仓库里存的就是 LF…`（新）**：`git ls-files --eol -z` 读 **`i/` 字段**（`:191-205`）；
6. `build-client.mjs` 显式 utf8（既有）。

**「读索引而不是工作副本」已证实**：

- 真实工作区此刻有 **5 个 `w/crlf`**，用例 5 仍绿 —— 若它读工作副本必红；
- 反向：隔离仓里提交一个 CR-only 的 `test/cr-only.md`（18 字节、2 个 CR、0 个 LF），`git ls-files --eol` 报 **`i/-text`**（即使属性写了显式 `text eol=lf`，git 也不归一化、原样存），用例 5 **红**并报 `test/cr-only.md: 仓库里存的是 i/-text（应为 i/lf）`；
- 用例 4/5 的 git 调用是「一次拿全量 + `-z`」，不是 181 次逐文件调用。

**耗时**（本机实测，与开发给的量级一致，甚至更快）：

| 项 | 实测 |
|---|---|
| `git check-attr -z text eol diff -- <181>` 单次 | 43–56 ms |
| `git ls-files --eol -z` 单次 | 101 ms |
| 用例 4 / 用例 5 | 126.8 ms / 121.2 ms |
| `test/encoding.test.mjs` 6 条全套 | **440 ms**（本卡前基线文件跑全套也在同一量级） |
| `npm test` 全套（新 / 基线） | **41.1 s / 40.5 s（+0.6 s，约 +1.5%，噪声内）** |

**变异（我重做的 6 组 + 补的 2 组，全部实跑；每轮按原始字节还原，`Get-FileHash` 复核 `a299e799…` 一致）**：

| # | 变异 | 预期 | 实测 | 报文 |
|---|---|---|---|---|
| M1 | 删 `package.json text eol=lf` | 红 | **红** | 用例 4：`package.json: text=unspecified（新增文件类型时到 .gitattributes 补一条 text eol=lf）` |
| M2 | `*.png binary` → `*.png text eol=lf` | 红 | **红** | 用例 4：`docs/guard-blocked.png: 二进制没标 binary（text=set diff=unspecified）` |
| M3 | `*.md text eol=lf` → `eol=crlf` | 红 | **红** | 用例 3 + 用例 4 |
| M4 | 最前面加 `* text=auto`（兜底） | 绿 | **绿** | —— |
| M5 | `* text=auto eol=lf` + 删 `package.json` 一条 | 红 | **红** | 用例 4：`package.json: text=auto` |
| M6 | `icon.svg text eol=lf` → `*.svg binary` | 红 | **红** | 用例 4：`icon.svg: text=unset` |
| M8 | 隔离仓提交 CR-only 的 `test/cr-only.md` | 红 | **红** | 用例 5：`i/-text` |
| **新增 A** | 隔离仓 `git add` 一个未钉的 `test/new-type.txt`（LF 文本） | 红 | **红** | 用例 4：`test/new-type.txt: text=unspecified` |
| **新增 B** | 隔离仓 `git add` 一个含 NUL 的 `test/data.bin`（未打标） | 红 | **红** | 用例 4：`test/data.bin: 二进制没标 binary（text=unspecified diff=unspecified）` |

→ 「新增一种没钉过的文件类型」与「新增二进制没打标」两类回流都确实被拦住，且报文能直接告诉人怎么补。

### 3.6 要点 6：「需要重新检出的 5 个文件」清单与命令

**清单正确**：`git ls-files --eol | grep w/crlf` = `.gitignore`、`cordis.patch.yml`、`icon.svg`、`package-lock.json`、`package.json` —— 正是 5 个新钉的文本文件（`i/lf`、`w/crlf`、`attr/text eol=lf`）。

**命令正确性（逐段验证）**：

- 取路径：`git ls-files --eol | Select-String 'w/crlf' | ForEach-Object { $_.Line.Split("`t")[1] }` → 实测输出恰好这 5 个相对路径（`--eol` 的 eol 段与路径之间是 TAB，解析没问题）。
- 删 + checkout：在隔离仓**照抄这一行**跑：`w/crlf 5 → 0`、`icon.svg 607 → 601`、`git status --short` 干净。✔
- **但**（与 B1 同源）：把其中的 `git checkout -- $_` 单独拿出来跑（不删文件）**不会生效**；`git checkout -f --`、`git restore --`、`git checkout-index -f --` 同理。
- **安全性**：只对当前工作区的那 5 个路径做删除 + 从索引取回；不碰 refs、不碰共享 `.git` 的对象库，索引是**每个 worktree 各自一份**（`.git/worktrees/<id>/index`），因此**在其它四个工作区里对同样命令不会有任何交互影响**；我在四份检出的 `git status --short` 前后各查一次，未变。
- **唯一风险**：会丢掉这 5 个文件上的未提交改动（建议 S3）。另外若 `git checkout --` 因权限失败（开发沙箱就是这种情形），文件已被删除 → 建议命令改成「先确认干净，再逐文件删+取回」，或先备份。

**给 owner 的准确步骤**（可直接抄，PowerShell，在每个检出各跑一次）：

```powershell
# 1) 先确认这 5 个文件没有本地未提交改动（有就先 commit/stash）
git status --short

# 2) 它们还是 CRLF 吗？（应列出 5 个：.gitignore / cordis.patch.yml / icon.svg / package-lock.json / package.json）
git ls-files --eol | Select-String 'w/crlf'

# 3) 删掉再检出（必须删；直接 checkout/restore 不会重写内容等价的文件）
git ls-files --eol | Select-String 'w/crlf' | ForEach-Object { $_.Line.Split("`t")[1] } |
  ForEach-Object { Remove-Item -LiteralPath $_; git checkout -- $_ }

# 4) 复验：第 3 步应为空、工作区应干净的（合并本卡 3 个文件后只剩它们的改动）
git ls-files --eol | Select-String 'w/crlf'
git status --short
```

（bash 等价见自测记录 §7.1；两种都只在**当前检出**生效，中心仓不需要任何 `--renormalize` 补交。）

### 3.7 要点 7：污染检查

```
git worktree list  → 只有 4 个检出（cli-host-launcher / host-stable-discovery 的目录已不存在，无对象可查）
```

| 工作副本 | HEAD | `git status --short` |
|---|---|---|
| `Documents/projects/dsh-io-workbench`（主检出） | `main` @ `470ffee` | `?? deliverables/` |
| `workspaces/…/client-encoding-guard` | `client-encoding-guard` @ `470ffee` | 空 |
| `workspaces/…/fix-dshpane-sidebar-collapse` | `fix-dshpane-sidebar-collapse` @ `f12631f` | `?? deliverables/` |
| `workspaces/…/repo-full-lock`（本卡） | `repo-full-lock` @ `470ffee` | ` M .gitattributes` / ` M README.md` / ` M test/encoding.test.mjs` |

- 主检出 `.gitattributes` 仍是 `470ffee` 版（384 字节、sha256 `93B439A16C1CDBBC…`），未被本卡碰过；
- 共享 `.git/info/attributes` 不存在；属性只来自仓库内 `.gitattributes`；
- 唯一的 eol 相关配置是 `file:E:/Program Files/Git/etc/gitconfig  core.autocrlf=true`（机器级，本卡未改）；
- 两处 `?? deliverables/` 是本卡之前就有的未跟踪目录；我对任何工作区都没有执行 `checkout`/`reset --hard`/`clean`。

### 3.8 要点 8：全量回归与构建

| 项 | 实测 |
|---|---|
| 基线 `470ffee`（把 3 个文件按 `git checkout-index` 还原成索引版后跑，跑完还原） | `tests 747 / pass 744 / fail 3`，40.5 s |
| 本卡之后 | `tests 749 / pass 746 / fail 3`，41.1 s |
| 失败项 | 两条运行**同名同数**：`architecture: the documented L0 list matches the real core`、`locale metadata is complete in English and Chinese and points at the detail document`、`docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` |
| 新增用例数 | 749 − 747 = **2**，与自述一致（另 1 条断言加进既有用例、不计数） |
| `node scripts/build-client.mjs` | `client.js generated regions already up to date`（无重写、无报错） |
| 构建后 `git status --short` | 只有 ` M .gitattributes` / ` M README.md` / ` M test/encoding.test.mjs`，`client.js` 干净 |

> 基线跑法说明：不能改共享 `.git`，所以用 `git checkout-index -a --prefix=%TEMP%\head\` 把索引（= `470ffee` 内容）导出到临时目录，再用字节拷贝把它换进工作区跑一次 `npm test`，跑完立刻还原（3 个文件 sha256 复核：`.gitattributes` `A299E799…`、`README.md` `ADB583EE…`、`test/encoding.test.mjs` `4AD01283…`，与交付清单一致）。换进去时 `git status --short` 变空，反过来证明导出与索引逐字节一致。

### 3.9 要点 9：四条铁律

| 铁律 | 结论 |
|---|---|
| 改动最小 | 只有 3 个文件、112 增 23 删；`.gitattributes` 只加属性行与解释注释；`test/` 只加 2 条用例 + 1 条断言 + 把 `check-attr` 改 `-z` 批量；`README.md` 只动「架构」一节 1 条并新增 1 条。**没有业务代码、没有 scripts、没有 host/client-src、没有 package.json。** |
| 注释只讲为什么 | 新注释都是「为什么这么钉」（icon.svg 为何按文本、为何不上通配、CRLF 不会让守卫红的原因、`-z` 的原因、为何自分类）；无复述代码的噪音注释。 |
| 无范围外改动 | `git diff --check` 干净；无 BOM（3 文件 `bom=False`）、无 CR（`cr=0`）、无 NUL；文件权限 181 个全是 `100644`；**未改 `.git` 配置**（`core.autocrlf/core.eol/info/attributes` 均未动）。 |
| 不把没跑通写成通过 | 见 §4：本报告把「沙箱里没在真工作区跑的那一步」明确列为未覆盖项。 |

---

## 4. 未覆盖项与剩余风险

1. **没在真工作区跑过「删文件再检出」**（共享 `.git` 索引不可写），只在隔离重建仓验证过同一命令；owner 在正常权限的检出上跑一次并复验 `w/crlf` 为空才算闭环。
2. **没验证 macOS/Linux 检出**（本机 `core.autocrlf=true`）。逻辑上 `eol=lf` 与平台无关，但没实测就是没实测。
3. **没验证 `npm publish` 打包出的 `icon.svg`/png 字节**。若 owner 没做 §3.6 的重新检出，打包拿到的 `icon.svg` 仍是 CRLF（601 vs 607 字节）——这不影响功能，但是「全锁」的现实缺口。
4. **NUL-free 二进制是已知盲区**（见 S1）：守卫与 git 用同一启发式，此类文件会陷入「红且无正确修法」。
5. **`cli-host-launcher`、`host-stable-discovery` 两个工作区无法体检**：目录与 worktree 记录都已不存在。
6. **3 条既有失败**（L0 清单、locale 元数据、`docs/DETAIL.md` 缺失）属基线缺陷，本卡边界外，未修也未加重。
7. 本报告的全部变异都在工作区 `.gitattributes` 与隔离仓里完成，**结束后工作区 3 个文件 sha256 与交付清单逐字节一致**；隔离仓位于 `%TEMP%\rev-eol\`，与共享 `.git` 无关。

---

## 5. 给调度方的一句话

技术面 181/181 全锁、守卫与变异、不上通配的决策我都独立跑过，成立；**退回只因 `README.md:252` 那条给 owner 的「`git checkout -- <文件>`」实测不生效（连带「git diff 出整文件噪声」的说法也不成立）**，改成「删掉文件再 checkout」即可，其余可直接合。
