# U-repo-eol-full-lock · 自测记录

- 卡片：把「半锁」补成「全锁」——仓库行尾/编码策略覆盖全部文件
- 执行者：全栈开发 寇豆码（Orca worker，task `task_b9daa3b4741f`；评审后修订 task `task_ffa5e3998073`）
- 工作区 / 分支：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/repo-full-lock` @ `repo-full-lock`
- 基线：`main` @ `470ffee`（本工作区 HEAD 与基线同点；本卡改动**未提交**，原因见 §0）
- 改动文件：`.gitattributes`、`test/encoding.test.mjs`、`README.md`（`git diff --stat`：15 / 117 / 7 行）
- **修订 v2（评审 B1 退回）**：`README.md:252` 给 owner 的重检出命令（单独 `git checkout -- <文件>`）实测无效、且「`git diff` 会出现整文件噪声」这句后果不成立 → 已改正 `README.md:252-254` 并**在本工作区实跑验证**（§7.1 有命令原文与前后输出），§7 整节重写，§0 / §9 / §10 同步。技术结论（181/181 覆盖、不上通配、10 组变异）**一律未改**。
- 一句话结论：7 个未钉文件按「5 个文本 → `text eol=lf`、2 张 png → `binary`」补齐，被跟踪文件 **181/181 全覆盖**；**不上 `* text=auto`**（裸 `* text=auto` 实测达标不了；`* text=auto eol=lf` 与逐条钉在「staged / 内容变更 / 需重检出的文件数」三项上**完全等价**，差别只在"谁来分类"）；新增 2 条批量守卫用例 + 1 条孤立 CR 断言，**10 组变异**红/绿全部符合预期；`npm test` **749 条 / 失败 3 条**，与基线 **747 / 3** 同名同数；四个工作副本互不污染。

---

## 0. 环境与沙箱约束（先读，否则会误读后面所有"没做"）

1. **共享 `.git` 的写入被沙箱拒绝**，因此本卡**没有提交**：
   - `git add` → `error: insufficient permission for adding an object to repository database C:/…/dsh-io-workbench/.git/objects`
   - `git checkout` → `fatal: Unable to create '…/.git/worktrees/repo-full-lock/index.lock': Permission denied`
   - 三个改动文件留在工作区，由有写权限的评审/owner 提交（与上一张卡的交付形态一致）。
2. 因为 `git add --renormalize` 不能在真工作区跑，§3 的全部 renormalize / 检出实验都在 `%TEMP%` 的**忠实重建仓**里做——重建保真度有证明（§3.1）。
3. 真工作区的 `.gitattributes` 改动**只影响下次检出**，不会改写已有工作副本。初版交付时我**没有**改写本工作区那 5 个 CRLF 工作副本（沙箱里索引不可写，改了会让 `git status` 假报 ` M`）；**评审后修订（v2）已在本工作区实跑「删掉再检出」把它们落成 LF**，命令与前后输出见 §7.1。
4. `deliverables/` 在主检出目录下、在沙箱工作区之外，本文件是单独申请权限写出的。

---

## 1. 现状复核（全部自己量，不复用上一张卡的结论）

```sh
git ls-files | wc -l                 # 181
git config --get core.autocrlf       # true
git config --get core.eol            # (未设置)
Test-Path .git/info/attributes       # False（排除"额外的全局属性"这个干扰项）
git ls-files --eol                   # i/ 与 w/ 两列
git check-attr text eol diff -- <181 个路径>
```

| 量 | 结果 |
|---|---|
| 被跟踪文件 | **181**：`88` `.mjs`、`82` `.js`、`4` `.json`、`2` `.png`、`.gitattributes`、`.gitignore`、`icon.svg`、`cordis.patch.yml`、`README.md` → **文本 179 + 二进制 2** |
| 索引里存的（`i/`） | **179 个 `i/lf`** + 2 个 `i/-text` → 仓库里存的文本本来就已经是纯 LF |
| 工作副本（`w/`） | **174 `w/lf` + 5 `w/crlf`** + 2 `w/-text` |
| 5 个 CRLF 工作副本是哪些 | `.gitignore`、`cordis.patch.yml`、`icon.svg`、`package.json`、`package-lock.json` —— **恰好就是 5 个未钉的文本文件** |
| 现状属性覆盖 | `eol=lf` 生效 174 / 181；`text` 未指定 7 / 181；`git ls-files --eol` 第三列 `attr/` 为空的有 7 个（= 未钉文件） |

> 上一张卡评审记的是「179 个被跟踪文件」，本卡实测 **181**。差的 2 个不是本卡引入的：`git ls-files` 现在就是 181 条（本卡只改了 3 个已有文件，没有新增文件）。**以本卡实测 181 为准**，174 + 5 + 2 = 181 自洽。
>
> 「5 个 CRLF 工作副本 = 5 个未钉文本文件」这条是本次最直接的因果证据：`core.autocrlf=true` 下，**钉住的文件**被 `eol=lf` 强制写成 LF，**没钉的**就按本机策略落成 CRLF。半锁的病根就在这 5 个文件上。

---

## 2. 7 个未钉文件的分类表

字节统计口径：`ReadAllBytes` 后直接数 NUL / CR / LF，不做任何解码。

| 文件 | 字节 | NUL | CR / LF | 判定 | 用的属性 | 依据 |
|---|---|---|---|---|---|---|
| `.gitignore` | 472 | 0 | 35 / 35 | 文本 | `text eol=lf` | 纯 UTF-8 文本、无 NUL、35 个行尾全是成对 CRLF（没有孤立 CR）；带点前缀没有扩展名，`*.js`/`*.md` 之类通配**一条都覆盖不到它**，是本机 5 个 CRLF 工作副本之一 |
| `cordis.patch.yml` | 70 | 0 | 3 / 3 | 文本 | `text eol=lf` | YAML 文本，`package.json` 的 `dsh.bundle.patch` 指向它、手写维护；`.yml` 同样没有任何通配覆盖 |
| `package.json` | 1 469 | 0 | 57 / 57 | 文本 | `text eol=lf` | 手维护清单，评审要读它 |
| `package-lock.json` | 28 777 | 0 | 785 / 785 | 文本 | `text eol=lf` | npm 自己按 **LF** 写锁文件，钉 `eol=lf` 与工具输出一致 → 以后 `npm install` 不会反复带出行尾噪声 |
| `icon.svg` | 607 | 0 | 6 / 6 | **文本（XML）** | `text eol=lf` | 见 §2.1 |
| `docs/guard-blocked.png` | 57 353 | **779** | 156 / 174 | 二进制 | `*.png binary` | PNG 头 + 大量 NUL（前 8000 字节就有），行尾统计在这里没有意义 |
| `docs/input-colors.png` | 81 290 | **1 278** | 237 / 279 | 二进制 | `*.png binary` | 同上 |

分类结果：**文本 5 个 → `text eol=lf`；二进制 2 个 → `*.png binary`（= `-text -diff -merge`）**。这里没有一刀切：文本沿用既有策略（与 `*.js`/`*.md` 同一档），二进制单独打标。

### 2.1 `icon.svg` 为什么按文本处理（不是二进制）

判断依据，按证据强弱排：

1. **字节证据**：607 字节、**0 个 NUL**、严格 UTF-8 解码通过、6 个 CR 全部成对（`CR` 紧跟 `LF`，不是被当成行尾字符的二进制数据）。首行 `<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36" fill="none">`，正文是 `<rect …/>`、`<path d="M8.2 9.4v1.7…" stroke="#4f9cb5" …/>`，100% 是手写 SVG。
2. **角色证据**：`package.json` 里 `exports["./icon"] = "./icon.svg"`、`files` 数组也列了它 —— 它是**被发布的图标源文件**，不是构建产物。源文件要能被评审看见 diff。
3. **成本不对称**：标成文本的代价是"它会被归一化成 LF"（正确且想要的）；标成二进制的代价是 `git diff` 从此**不再显示内容**，而且"编辑器怎么写就怎么入库"（行尾漂移不再被归一化、真文本被当二进制原样存），**且守卫会红**（M6 实测）。
4. **反方论证被否**：有人说"图标是资产、改不改看得见都无所谓、标 binary 更省事"——但这是 6 行文本、手改的源文件，"省事"换来的是评审看不见改动 + 属性与内容不符。宁可让它在 diff 里可读。

结论：`icon.svg text eol=lf`。守卫里也按文本要求它（见 §5、M6）。

---

## 3. `* text=auto`：决策与数字

### 3.1 测量方法与保真度证明

真工作区不能 `git add`（§0）。做法：在 `%TEMP%` 用**当前工作副本的原始字节 + 当前 `.gitattributes` + 全局 `core.autocrlf=true`** `git init` 一个新仓、`git add -A`、`git commit`，然后：

- 比对重建仓索引与真索引：`git ls-files -s` **181 条逐行完全相同 → `rebuilt index identical to real index: True`**（连 blob 哈希都一致），说明这份重建可以代表真仓；
- 每个候选策略都是：写入 `.gitattributes` → 提交它本身（避免把属性文件自己的改动算进统计）→ `git add --renormalize .` → `git diff-index --cached --numstat HEAD`；
- **纯行尾 vs 内容变更**用 `git diff-index --cached --ignore-cr-at-eol --numstat HEAD` 区分：`staged − 去掉 CR 差异后仍非空` = 纯行尾变更；剩下的才是内容变更。
- 「检出后仍 CRLF」是每轮**删掉全部被跟踪文件再 `git checkout -f -- .`** 后数 `w/crlf`（不删文件时 `checkout -f` 不会重写已存在的文件，见 §7.1）。

### 3.2 数字

| 变体 | 会被 staged | 其中纯行尾变更 | **内容变更** | 重新检出后仍 CRLF |
|---|---|---|---|---|
| A 现状（6 条规则，半锁） | 0 | 0 | **0** | **5** |
| **B 逐条钉 7 个（本卡采用）** | 0 | 0 | **0** | **0** |
| C B + `* text=auto` | 0 | 0 | 0 | 0（显式规则优先，通配被完全遮蔽） |
| D B + `* text=auto eol=lf` | 0 | 0 | 0 | 0 |
| E 6 条 + `* text=auto`（**只**上通配） | 0 | 0 | 0 | **5 ← 达标不了** |
| F 6 条 + `* text=auto eol=lf`（**只**上通配） | 0 | 0 | 0 | 0 |
| G B 但把两张 png 标成 `*.png text` | **2** | 0 | **2** ← 内容被改坏 | 0 |

三条硬结论：

1. **行尾归一化本身带来 0 个文件变更**：A/B/C/D/E/F 全部 `staged = 0`、`内容变更 = 0`。和上一张卡评审的实测一致——**全仓规范化不会引爆一次大提交**，因为索引里 179 个文本文件早就是纯 LF 了。
2. **裸 `* text=auto`（E）达标不了**：它只把属性设成 `text=auto`，`eol` 仍未定，`core.autocrlf=true` 照样把 5 个文件写成 CRLF（实测 `w/crlf = 5`）。要想靠通配达到目的，必须写 `* text=auto eol=lf`（F）。
3. **G 证明"分类权交给谁"是真代价**：把 png 标成文本后，`--renormalize` 会真的去"归一化"二进制里的字节——2 个文件内容变更，工作副本从 57 353 → 57 524 字节、81 290 → 81 567 字节，**PNG 直接坏了**。这就是"让 git 的内容嗅探替我们决定哪个是二进制"的风险标价。

### 3.3 结论：不上 `* text=auto`

因为 D / F（`* text=auto eol=lf`）与 B（逐条钉）在**所有可量化指标上完全等价**：0 staged、0 内容变更、0 残留 CRLF、需要重新检出的都是同样这 5 个文件。既然成本一样，选哪个只看"分类权":

- **上通配**：任何新扩展名的文件自动变成 `text`，二进制与否由 git 的"前 8000 字节找 NUL"嗅探决定；判错是**静默改坏**（G 的标价）。
- **逐条钉 + 守卫**：漏钉时用例**立刻变红并指名文件**（M1 / M6 / M7 实测），决策留在人手里；补一条属性即绿。

选后者。另外这个门是**双向**的，不是单向门：

- 有人将来想加 `* text=auto` 当兜底 → M4 实测**绿**（8 条显式规则优先级更高，属性不变），守卫不拦；
- 有人想用通配**代替**逐条钉 → M5 实测**红**（`package.json: text=auto`）。

所以"要不要通配"这件事随时可以重开，代价是一行属性；而不是"现在不上以后就上不了"。

### 3.4 「不上」之后的后果（必须写清）

1. **中心仓零变更**：合并这 3 个文件不需要任何重新提交内容，`git add --renormalize` 是 0 个文件（上通配也是 0）。
2. **每台机器 / 每个工作区要重新检出一次那 5 个文件**（属性只影响下次检出）——不做的话工作副本仍是 CRLF，`git diff` 出整文件噪声。**`npm test` 不会红**（守卫读的是仓库里存的那份），所以这件事没有"自动提醒"，必须写进文档让人做（§7 给了可执行的一行命令，并在隔离仓实测过）。
3. **新增一种没钉过的文件类型**：在本机立刻被写成 CRLF，`npm test` **红并指名文件**（不是静默放过）；补一条 `text eol=lf` 即绿。
4. **新增一个二进制文件却没打标**：同样红（用例按字节判它必须是 binary）。
5. 若将来上 `* text=auto eol=lf`：守卫会因为 `text=auto ≠ set` 对每个未钉文件报红（M5），需要把守卫的 `text === 'set'` 放宽成 `set | auto`（一行）——这是刻意的：**通配只解决"入库归一化"，不解决"这个文件类型是谁拍的板"**。

---

## 4. `.gitattributes` 最终全文（18 行，983 字节，LF，无 BOM）

```gitattributes
# 只钉构建产物与源码文本，不做全仓 * text=auto：Windows 上 core.autocrlf=true 会把工作区写成 CRLF，
# 与脚本写出的 LF 一比对就是一次几十行的纯行尾噪声 diff。策略见 README「架构」一节。
# 被跟踪的 179 个文本文件全部在此钉住（没钉的由 test/encoding.test.mjs 变红兜住，所以不需要 * 兜底）。
client.js text eol=lf
*.mjs text eol=lf
*.js text eol=lf
*.md text eol=lf
locale/*.json text eol=lf
.gitattributes text eol=lf
.gitignore text eol=lf
cordis.patch.yml text eol=lf
package.json text eol=lf
package-lock.json text eol=lf
# icon.svg 是 6 行纯文本 XML（607 字节、无 NUL、严格 UTF-8 可解），按文本钉才能让图标改动出可读 diff；
# 把真文本标成 binary 等于让评审看不见它怎么改的。
icon.svg text eol=lf
# 两张 png 是仓库里唯一的真二进制：binary = -text -diff -merge，git 不再对它做行尾转换或文本 diff。
*.png binary
```

逐条作用（覆盖数是实测的匹配文件数，加起来 181）：

| 行 | 覆盖 | 作用 / 为什么是这条 |
|---|---|---|
| `client.js text eol=lf` | 1（与 `*.js` 重叠） | 构建产物单独点名：`scripts/build-client.mjs` 按 UTF-8/LF 写它，这条是产物侧的硬锁。留着是因为 `*.js` 若被别人改动，产物不该跟着松 |
| `*.mjs text eol=lf` | 88 | 全部脚本与用例（`scripts/`、`test/`） |
| `*.js text eol=lf` | 82 | `index.js`、`client.js`、`host/**`、`client-src/**` —— 通配无斜杠即全仓匹配，任何层级都覆盖 |
| `*.md text eol=lf` | 1 | `README.md` |
| `locale/*.json text eol=lf` | 2 | `locale/en.json`、`locale/zh.json`（运行时文案，必须可读、必须 LF） |
| `.gitattributes text eol=lf` | 1 | 让策略文件自己也守规矩（否则它自己是唯一例外） |
| `.gitignore text eol=lf` | 1 | **本卡新增**（§2） |
| `cordis.patch.yml text eol=lf` | 1 | **本卡新增**（§2） |
| `package.json text eol=lf` | 1 | **本卡新增**（§2） |
| `package-lock.json text eol=lf` | 1 | **本卡新增**（§2，与 npm 的 LF 输出对齐） |
| `icon.svg text eol=lf` | 1 | **本卡新增**（§2.1） |
| `*.png binary` | 2 | **本卡新增**：`binary` = `-text -diff -merge`，两张 png 不再做行尾转换、不再试文本 diff（G 证明标成 text 会改坏内容） |

> 没有 `* text=auto` 这一行，理由见 §3.3；也没有 `-text` 之类的否定规则，因为**空白即未钉**，由守卫兜住（§5）。

---

## 5. 守卫：覆盖"每一个被跟踪文件"

### 5.1 设计

在 `test/encoding.test.mjs` 新增 2 条用例，另在既有 `client.js` 字节用例里加 1 条断言（不加用例数）：

1. **`每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary`**
   - 取文件：`git ls-files -z`（一次调用，181 条）
   - 取属性：`git check-attr -z text eol diff -- <181 路径>`（一次调用，543 条记录；`-z` 让路径里带空格也不用转义）
   - **分类由用例自己按字节判**：前 8000 字节出现 NUL 即二进制（与 git 的判定口径一致）。**不拿 `.gitattributes` 自己的值来分类**——那样"把 png 标成 text"会自证绿（M2 就抓不到了）。
   - 断言：文本 → `text=set` 且 `eol=lf`；二进制 → `text=unset` 且 `diff=unset`。
   - 失败时逐条给出 `文件: 现值（该补什么）`。
2. **`被跟踪的文本文件在仓库里存的就是 LF（挡住 CRLF 与单 CR 入库）`**
   - 取数：`git ls-files --eol -z`（一次调用，181 行），读 **`i/` 字段**（索引里存的那份），不是工作副本；
   - 断言：每个非二进制、非空文件必须 `i/lf`。
   - 一条同时挡两件事：**CRLF 入库**（`i/crlf`）和**单 CR 入库**（git 把带孤立 CR 的文本当二进制、原样存，报 `i/-text`）。
3. **既有用例 1（`client.js 工作区副本…`）新增孤立 CR 扫描**：`bytes[i] === 0x0d && bytes[i+1] !== 0x0a` 即记一处。理由见 §5.2。

### 5.2 评审登记的边界项「单 CR」：**纳入**，不再只登记

- **入库侧**（真正会留下来的那份）：用例 2 直接挡。实测 git 2.54 的行为是——带孤立 CR 的文本，**即使**属性写了 `text eol=lf`（显式，不是 auto），`git add` 也**不做归一化、原样存**，`ls-files --eol` 报 `i/-text`；commit 之后 checkout 回来还是 CR。也就是：**单 CR 一旦入库就是永久的，没有自愈路径**，所以必须断言。
- **工作副本侧**（构建真正读的那份）：用例 1 原来只查 `includes(CRLF)`（成对），CR-only 恰好不命中成对 CRLF → 会绿；而 `node scripts/build-client.mjs` 会因为找不到 region 标记直接抛错。所以加孤立 CR 扫描。
- 两处都能自证必红：**M8**（隔离仓里提交 CR-only 文件 → 用例 2 红，报文带 `i/-text`）、**M9**（隔离仓里把 `client.js` 写成 CR-only，15 054 个 CR / 0 个 LF → 用例 1 红）。

### 5.3 耗时（"太慢要说明取舍"——不必取舍，很便宜）

| 项目 | 耗时 |
|---|---|
| `git check-attr -z text eol diff -- <181 路径>` 单次 | ≈105 ms |
| `git ls-files --eol -z` 单次 | ≈115 ms |
| 用例「每个被跟踪文本文件都被钉住…」 | 128.7 ms（含读 181 个工作副本、只取前 8000 字节做 NUL 嗅探） |
| 用例「…在仓库里存的就是 LF」 | 153.5 ms（含再读一遍文件头） |
| `test/encoding.test.mjs` 6 条全套 | 386 ms（本卡前是 681 ms，之后把重复读文件去掉反而更快） |
| `npm test` 全套 | 本卡 38.2 s / 基线 40.3 s（新增守卫在噪声内，约 +0.4 s） |

取舍说明：为了不靠管道（沙箱里 `spawnSync` 带 pipe 会 `EPERM`），所有 git 调用都把 stdout **写进临时文件再读回**（沿用既有 `effectiveAttributes` 的做法）；也因此**只用「一次 git 调用拿全量」的形式**（`-z` + 批量路径），不做 181 次逐文件调用（那样约 181 × 40 ms ≈ 7 s，才是真的该躲的慢）。分类用的"读前 8000 字节"就 181 次 `readFileSync`，代价可忽略，所以没有为它做缓存或抽样。

---

## 6. 变异自证（10 组，全部实测）

做法：真工作区里只改 `.gitattributes`、只跑 `test/encoding.test.mjs`（`node --test --test-reporter=tap --test-isolation=none`），每轮结束按原始字节还原并核对 sha256（`restored .gitattributes sha256 match = True`）。M8/M9 需要写 `objects/`，放进 `%TEMP%` 隔离仓跑（§3.1 的重建方法）。

| # | 变异 | 预期 | 实测 | 红的用例 / 关键报文 |
|---|---|---|---|---|
| M0 | 不改（基线） | 绿 | **绿** | — |
| M1 | 删掉 `package.json text eol=lf` 一条 | 红 | **红** | 用例 4；`package.json: text=unspecified（新增文件类型时到 .gitattributes 补一条 text eol=lf）` |
| M2 | `*.png binary` → `*.png text eol=lf` | 红 | **红** | 用例 4（png 含 NUL → 用例自己的分类判它是二进制，属性却说是文本） |
| M3 | `*.md text eol=lf` → `eol=crlf` | 红 | **红** | 用例 3 + 4；`README.md: eol=crlf（应为 lf）` |
| M4 | 最前面加 `* text=auto`（兜底式） | 绿 | **绿** | 显式规则优先级更高、属性无变化 → 守卫不拦"兜底" |
| M5 | 加 `* text=auto eol=lf` 并删掉 `package.json` 一条（通配代替逐条钉） | 红 | **红** | 用例 4；`package.json: text=auto` |
| M6 | `icon.svg text eol=lf` → `*.svg binary` | 红 | **红** | 用例 4；`icon.svg: text=unset`（它是真文本，§2.1） |
| M7 | 只留 `client.js text eol=lf`，其余全删 | 红 | **红** | 用例 3 + 4（178 个文件未钉） |
| M8 | 隔离仓里提交一个 CR-only 的 `test/cr-only.md` | 红 | **红** | 用例 5；`test/cr-only.md: 仓库里存的是 i/-text（应为 i/lf）` |
| M9 | 隔离仓里把 `client.js` 写成 CR-only（636 388 字节 / 15 054 个 CR / 0 个 LF） | 红 | **红** | 用例 1（新增的孤立 CR 断言） |
| M10 | M9 之后 `git checkout -f -- client.js` 还原 | 绿 | **绿** | — |

覆盖了验收要求的四类：删掉某类规则（M1/M7）、把二进制标成文本（M2）、把 `eol` 改成 `crlf`（M3）、`* text=auto` 加上/去掉（M4 绿 / M5 红）。额外补了三组：字体反方向（M6 文本标成二进制）、入库侧单 CR（M8）、工作副本侧单 CR（M9）。**没有任何一组是"该红却绿"或"该绿却红"。**

---

## 7. 生效步骤（**给 owner / 其它机器的行动项**）· 评审 B1 后重写

> v1 给的第一种做法（单独 `git checkout -- <文件>`）**实测无效**，同句里的「`git diff` 会出现整文件噪声」也不成立。下面这一节全部改成**在本工作区（`repo-full-lock`）亲手跑过**的版本，命令与前后输出照抄实测。

### 7.1 命令：先删掉再检出（可直接复制，PowerShell，每个检出各跑一次）

```powershell
git ls-files --eol | Select-String 'w/crlf' | ForEach-Object { $_.Line.Split([char]9)[1] } | ForEach-Object { Remove-Item -LiteralPath $_; git checkout -- $_ }
```

执行前先 `git status --short` 看一眼：命令列出来的文件上如果有你自己的未提交改动，会被这条命令丢掉。

**（1）单独 `git checkout -- <这 5 个文件>`：退出码 0，什么都没变**

| 文件 | 操作前 | 操作后（同一命令跑完复测） | `w/` |
|---|---|---|---|
| `.gitignore` | 472 字节 / cr=35 | **472 字节 / cr=35** | crlf |
| `cordis.patch.yml` | 70 / cr=3 | **70 / cr=3** | crlf |
| `icon.svg` | 607 / cr=6 | **607 / cr=6** | crlf |
| `package.json` | 1 469 / cr=57 | **1 469 / cr=57** | crlf |
| `package-lock.json` | 28 777 / cr=785 | **28 777 / cr=785** | crlf |

`git ls-files --eol` 也还是 5 条 `i/lf  w/crlf  attr/text eol=lf`。原因：索引里是 LF、工作副本是 CRLF，归一化后两者等价，git 认为不需要重写文件（`-f` / `git restore --` / `git checkout-index -f --` 同理，评审逐条验过）。

**（2）删掉这 5 个文件再 `git checkout -- <这 5 个文件>`：`w/crlf` 5 → 0**

| 文件 | 操作前 | 操作后 | 变化 |
|---|---|---|---|
| `.gitignore` | 472 / cr=35 / crlf | **437 / cr=0 / lf** | −35 |
| `cordis.patch.yml` | 70 / cr=3 / crlf | **67 / cr=0 / lf** | −3 |
| `icon.svg` | 607 / cr=6 / crlf | **601 / cr=0 / lf** | −6 |
| `package.json` | 1 469 / cr=57 / crlf | **1 412 / cr=0 / lf** | −57 |
| `package-lock.json` | 28 777 / cr=785 / crlf | **27 992 / cr=0 / lf** | −785 |

减掉的字节数与 CR 数**逐个相等**（35 / 3 / 6 / 57 / 785）——变的就是那批 `\r`。跑完 `git status --short`：

```
 M .gitattributes
 M README.md
 M test/encoding.test.mjs
```

那 5 个文件**不在**列表里：内容没变，只是工作副本字节落成了 LF。

**（3）用上面那一行命令原样跑（不是手工点名 5 个文件）**：`pipeline exit=0`、`w/crlf 5 → 0`、`.gitignore 472 → 437`、`icon.svg 607 → 601`、`git status --short` 与上一步相同。所以给 owner 的是**验证过的那一条**，不是"示例"。

（`--eol` 输出里 eol 段与路径之间是 TAB，代码块里的 `[char]9` 就代表 TAB——用 `[char]9` 而不是 `` "`t" ``，是为了让这条命令能原样贴进 Markdown 代码块。**bash 写法本次没在这个仓上验过，所以不写。**）

### 7.2 「重检出是为了换字节，不是为了消 diff」（v1 的说法已改正）

- 属性生效**之后** `git status` / `git diff` 本来就是干净的：CRLF 工作副本经归一化与索引等价，差异为零。本工作区实测（那 5 个文件还是 CRLF 时）：`git diff --stat -- <这 5 个路径>` **空输出**，`git status --short` 只列出本卡改的 3 个文件、没有那 5 个。
- 所以重检出的**唯一目的**是把工作副本的**字节**换成 LF，好让 `npm publish` 一类按字节读工作副本的工具拿到 LF（评审 §4 未覆盖项 3：不重检出的机器打包出的 `icon.svg` 还是 607 字节的 CRLF 版）。
- 「整文件噪声 diff」是属性生效**之前**（索引里就存着 CRLF）的症状，不是现在的后果。
- 另一个准确说法：工作副本停在 CRLF 时**守卫不会红**（它读的是索引里那份），所以这件事没有自动提醒，只能靠人按 7.1 做。
- ⚠️ 只在本沙箱出现的假象（免得别人复现时困惑）：如果**用备份把 CRLF 字节拷回去**而不是靠 `git checkout`，文件的 stat 变了、而本沙箱的索引锁被 ACL 拒绝（`git rev-parse --git-path index` → `…/.git/worktrees/repo-full-lock/index`，连提权到 `danger-full-access` 都建不了 `.lock`），git 无法把刷新后的 stat 写回索引，于是 `git status --short` 会把这 5 个文件报成 ` M` 而 `git diff` 同时为空。真实迁移场景（文件自从检出后没被动过、stat 与索引一致）不会出现——开工时 `w/crlf = 5` 而 `git status` 只列出 3 个文件就是证据。

### 7.3 其它检出里残留的不止 5 个（只读查过，未改动它们）

四个检出的 `w/crlf` 计数（表见 §9）：主检出 **24**、`client-encoding-guard` **174**、`fix-dshpane-sidebar-collapse` **175**、本工作区 **0**（已按 7.1 整改）。原因很直接：那三个检出的首次检出发生在 `eol=lf` 规则落地之前，几乎全仓都成了 CRLF。所以 7.1 的命令用 `ls-files --eol | w/crlf` **现算**、不写死文件名；`README.md:252` 也据此改成「还停在 CRLF 的工作副本（本卡钉住的是这 5 个；更早的检出里可能更多，命令会自己列全）」。

---

## 8. 构建与用例

| 项 | 结果 |
|---|---|
| `node scripts/build-client.mjs` | `client.js generated regions already up to date`（无重写、无报错） |
| 构建后 `git status --short` | 只有 ` M .gitattributes`、` M README.md`、` M test/encoding.test.mjs` —— **`client.js` 干净** |
| 基线 `470ffee`（改动前实测） | `tests 747 / pass 744 / fail 3`，40.3 s |
| 本卡之后 | `tests 749 / pass 746 / fail 3`，38.2 s（评审后修订里改完 README 又重跑一遍：仍是 `749 / 746 / 3`、同名同数，38.3 s） |
| `npm test`（= `node --test --test-isolation=none "test/*.test.mjs"`） | `tests 749 / pass 746 / fail 3`，退出码 1（全部来自下面 3 个基线失败） |
| 新增用例数 | **2**（749 − 747 = 2，正好是 §5 那条批量用例 + 仓库侧 LF 用例）；另有 1 条断言加进既有 `client.js` 用例，不计数 |

**失败项与基线同名同数**（3 个，一个不多一个不少，本卡未新增任何失败）：

1. `architecture: the documented L0 list matches the real core`
2. `locale metadata is complete in English and Chinese and points at the detail document`
3. `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary`

这 3 条是基线就有的缺陷（`docs/DETAIL.md` 缺失、L0 清单与 locale 元数据不同步），不在本卡边界（改它要动文档与 architecture 清单，属于另一张卡）。

---

## 9. 工作区污染检查（四个工作副本逐个体检）

`git worktree list` 实测只有 **4** 个检出（任务里提到的 `cli-host-launcher`、`host-stable-discovery` 已经不在 worktree 列表里，无对象可查）：

```sh
git -C <repo> rev-parse --abbrev-ref HEAD; git -C <repo> rev-parse --short HEAD
git -C <repo> status --short
```

| 工作副本 | 分支 @ HEAD | `w/crlf` | `git status --short` |
|---|---|---|---|
| `C:/Users/Administrator/Documents/projects/dsh-io-workbench`（主检出） | `main` @ `470ffee` | 24 | `?? deliverables/` |
| `…/workspaces/dsh-io-workbench/client-encoding-guard` | `client-encoding-guard` @ `470ffee` | 174 | `<clean>` |
| `…/workspaces/dsh-io-workbench/fix-dshpane-sidebar-collapse` | `fix-dshpane-sidebar-collapse` @ `f12631f` | 175 | `?? deliverables/` |
| `…/workspaces/dsh-io-workbench/repo-full-lock`（本卡） | `repo-full-lock` @ `470ffee` | **0** | ` M .gitattributes`<br>` M README.md`<br>` M test/encoding.test.mjs` |

- 主检出的 `.gitattributes` 仍是 `470ffee` 版本（384 字节，sha256 `93B439A16C1CDBBC…`），**没有被本卡碰过**——改动只写在 `repo-full-lock` 工作区的文件里。
- 共享 `.git/info/attributes` 不存在（`Test-Path` = False），本卡没有用"全局属性"旁路绕过仓库文件。
- 两处 `?? deliverables/` 是**本卡之前就存在**的未跟踪目录（历次卡片的自测记录放这里），不是本卡创建：本卡只在最后往主检出的 `deliverables/` 写入了本文件，目录仍以 `??` 一行呈现。
- **唯一的写操作**是在**本工作区**对这 5 个文件做「删除 + `git checkout -- <5 个文件>`」（§7.1），因为每个 worktree 的索引各一份、只影响本工作区；另外三个检出只做过只读查询（`rev-parse` / `status --short` / `ls-files --eol`），没有写任何东西。全程没有执行 `git checkout -- .`、`git reset --hard`、`git clean`。上表的 `w/crlf` 一列是修订时（评审后）实测的现场：本工作区开工时是 5，已按 §7.1 整改成 0。

---

## 10. 边界与"没做"清单（诚实版）

1. **没有提交**：`.git/objects` 与索引在沙箱里不可写（§0）。交付形态 = 3 个文件的工作区改动，由评审/owner 提交。
2. **工作副本的整改只做了本工作区**：v2 里按 §7.1 的命令把本工作区那 5 个文件落成 LF（实测见 §7.1）；主检出、`client-encoding-guard`、`fix-dshpane-sidebar-collapse` 三个检出一个字都没动（只读查过，§9），它们各自还需要跑一次 §7.1。
3. **没动业务代码**：`client.js`、`client-src/`、`host/`、`scripts/` 一个字没改；`scripts/build-client.mjs` 完全未改（既没动 `assertClientIsUtf8Text`，也没动写盘逻辑）。
4. **没改任何 git 配置**：`core.autocrlf` / `core.eol` / `info/attributes` 都没碰（那是每台机器的事，改了也带不走）。
5. **没有 kill / 启动真实桌面端**。
6. **3 个基线失败原样保留**（§8），属基线缺陷，本卡不修。
7. 本卡**没有**给 `.gitattributes` 加 `working-tree-encoding` 之类的新机制（评审提过的 `client.js` 历史 UTF-16 问题已经由上一张卡解决，本卡不重开）。

---

## 11. 交付文件清单（绝对路径 + sha256 + 字节）

| 文件 | 字节 | sha256 | 说明 |
|---|---|---|---|
| `…/repo-full-lock/.gitattributes` | 983 | `a299e799aeb516cef90f51ad5c64d31a4bce28f72c2cce257653d98f979cde45` | 补 5 条文本 + `*.png binary`（§4） |
| `…/repo-full-lock/test/encoding.test.mjs` | 10 197 | `4ad0128375e2a9103c21b74b3eb78a42ea826a873902e5434d70e28aa7afe788` | +2 条批量守卫用例、+1 条孤立 CR 断言、`check-attr` 改 `-z` 批量（§5） |
| `…/repo-full-lock/README.md` | 24 975 | `b998e14a3261ef359f021605f3d8cc56c4fd89f4a7730d9a2faccae161275b91` | 「架构」一节改写：全锁策略 + 为什么不上通配 + **重检出命令与真实后果（评审 B1 修订，§7）** |
| `…/deliverables/U-repo-eol-full-lock-自测记录.md` | — | — | 本文件 |

三个文件都是 **UTF-8 无 BOM、LF**（自查：`cr=0`、`nul=0`、`bom=False`）。
