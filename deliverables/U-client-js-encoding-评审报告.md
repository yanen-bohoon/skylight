# U-client-js-encoding · 评审报告

- 评审对象：工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/client-encoding-guard`
- 基线：`main` @ `b49b25c`（分支 `client-encoding-guard`，工作区 4 项未提交改动）
- 评审员：苟德拜（只审不改）
- 评审时间：以本报告生成时工作区状态为准
- 自测记录（被评审方）：`deliverables/U-client-js-encoding-自测记录.md`

---

## 一、结论

**通过。阻断 0 条，建议 7 条。**

四条上锁手段（显式写盘编码、`contents === current` 才跳过写盘、`.gitattributes eol=lf`、守卫用例）我逐条实跑复核，**核心防护是成立的**：

- 历史 UTF-16LE **从未进过 git**（我独立扫了 173 个历史 `client.js` blob），`build-client.mjs` / `sync-esp-log.mjs` 两个写盘点**从未写过非 UTF-8**——这两条与开发的说法一致。
- `.gitattributes` 生效后，`core.autocrlf=true` 与 `false` 两态下 `git checkout -- client.js` 都直接产出 636388 字节、`cr=0`（LF），跑构建后 `client.js` blob 仍等于 `5fa1a745`，`git status` 干净。
- 真实生成区漂移**没有被新的写回条件掩盖**（我注入了 region 漂移，构建输出 `client.js rebuilt: lib/i18n` 并把产物改回 `5fa1a745`）。
- `npm test`：基线 743/739/4 → 本卡 746/742/4，失败项**同名同数**，新增恰好 3 条且全绿。

但有 7 条建议，其中 3 条是与「上锁」目标直接相关的实质缺口（构建不能修 BOM/UTF-16、BOM 扫描漏 `host/**`、`client.js` 那条 `.gitattributes` 规则是纯冗余却被断言成不可删），以及 1 条根因叙述无证据支持（见建议 1、4、5、6、7）。

---

## 二、问题清单

### 阻断（0 条）

无。

### 建议（7 条，按严重度排）

#### 建议 1 · 构建只能修 CRLF，修不了 BOM / UTF-16——README 与自测记录把它的能力说过头了

- 位置：`scripts/build-client.mjs:415-424`（写回分支）、`README.md:251`、自测记录 §1.2 第 3 条与 §3「M2 还原」措辞
- 证据（我实跑，均在真工作区，跑完逐字节还原，`git hash-object client.js` 回到 `5fa1a745…`）：

| 变异 | 守卫用例 | `node scripts/build-client.mjs` 的结果 |
|---|---|---|
| client.js 改 CRLF（651442 字节 / cr=15054） | 🔴 用例 1 | `client.js normalized to UTF-8 / LF`，回到 636388 / cr=0 ✅ |
| client.js 加 UTF-8 BOM（636391 字节，首 3 字节 `ef bb bf`） | 🔴 用例 1 | **`client.js generated regions already up to date`，文件原封不动**，仍 636391 / `ef bb bf` / blob `0318aebc…` ❌ |
| client.js 改 UTF-16LE+BOM（1254312 字节，首 4 字节 `ff fe 77 00`） | 🔴 用例 1 | **抛错**：`Error: missing marker for region lib/i18n`（`build-client.mjs:395`）❌ |

原因：`build-client.mjs:415` 用 `readFileSync(clientPath,'utf8')` 读入，Node **不剥 BOM**，BOM 作为 `U+FEFF` 留在 `contents` 里，于是 `contents === current` 恒为真 → 判定 up to date、不写盘；UTF-16LE 则连 region 标记都匹配不上，直接抛一条与编码毫无关系的错误。

- 为什么算建议不算阻断：BOM / UTF-16 在历史里一次都没出现过（见复核记录 R1），而且守卫**会红**，不会静默放过；错的只是「怎么修」的说明书。
- 建议：写盘前先做字节判定——首 3 字节命中 `ef bb bf` / `ff fe` / `fe ff` 或前 4 KB 含 `0x00` 时，抛一条明确错误（如 `client.js 不是 UTF-8 文本（检测到 utf8 BOM），请从 git 取回快照后重跑构建`），而不是让它落到 `missing marker` 或 `already up to date`；同时把 `README.md:251` 与自测记录改成「CRLF 会被构建归一化；BOM / UTF-16 会直接报错并需要人工确认来源」。

#### 建议 2 · BOM 扫描漏了 `host/**`，而 `host/esp-log.js` 正好会被内联进 `client.js`

- 位置：`test/encoding.test.mjs:44-54`（只扫 `client-src` 与 `scripts`，共 41 个文件），`scripts/sync-esp-log.mjs:71,79`
- 证据：我对 `host/esp-log.js` 加 UTF-8 BOM，三条守卫用例**全绿**（`ℹ pass 3 / fail 0`）；还原后 blob 回 `e9c0d2f7…`。
- 链路：`sync-esp-log.mjs:71` 用 `readFile(ESP_LOG_SOURCE,'utf8')`（同样不剥 BOM）读 `host/esp-log.js`，`:79` 写进 `client.js` 的 `@esp-log` 块中部。BOM 落在文件中部，`encoding.test.mjs:33-41` 的三条断言（首字节 BOM / NUL / CRLF）**一条都抓不到**；`esp-log-drift` 那边比的是「块 vs 源」，源和块都带 BOM 时依旧一致，也抓不到。
- 成本：`host/` 下 44 个 `.js`，整个用例现在 5.9~11 ms，扩进去约 +8 ms，完全不构成负担。
- 建议：`sourceFiles('client-src'), sourceFiles('scripts')` 里加上 `'host'`（以及根目录 `index.js` 的 BOM 检查，一行 `readBytes('index.js')` 即可）。或者把「哪些目录要查 BOM」改成从 `git ls-files '*.js' '*.mjs'` / `CLIENT_REGIONS` 的来源列表推导，避免以后再漏。

#### 建议 3 · 用例 3 锁的是「文本长什么样」，不是「属性是否生效」；`client.js text eol=lf` 是纯冗余规则

- 位置：`test/encoding.test.mjs:58-74`、`.gitattributes:4`
- 证据（两次变异，各自只红用例 3，且**行为零变化**）：
  - M4：删掉 `client.js text eol=lf` 后 → `git check-attr eol -- client.js` 仍然返回 `client.js: eol: lf`（被第 6 行 `*.js text eol=lf` 兜住）；用例 3 红：`.gitattributes 缺少 client.js 的规则`。
  - M5：把该行改成 `client.js text eol=crlf` 后 → `git check-attr eol -- client.js` **仍然返回 `lf`**（gitattributes 后出现的规则覆盖前者，`*.js` 在第 6 行）；用例 3 红：`client.js 的规则没有声明 eol=lf`。
- 结论：`client.js text eol=lf` 对 `client.js` 的行尾行为**没有任何额外作用**（`*.js text eol=lf` 已经覆盖它），而当前断言把它升格成「删了/改了就红」的不可动实现细节——这正是「锁实现细节」的典型形态：测试红 ≠ 行为坏。
- 建议（二选一，都能保留防护强度）：
  1. 删掉 `.gitattributes:4` 这条冗余规则，用例 3 的 pattern 列表相应减到 4 条；`client.js` 由 `*.js` 覆盖。
  2. 保留规则但把断言改成**行为断言**：对每个 pattern 跑 `git check-attr eol -- <样本路径>` 断言 `lf`（例如 `client.js`、`index.js`、`scripts/build-client.mjs`、`README.md`、`locale/zh.json`），这样照料的是「属性真的生效」，而不是「文件里有没有某行字」。代价是用例会多一次 git 调用。

#### 建议 4 · 根因叙述里「某台机器上用编辑器存成 UTF-16LE」没有任何证据支持，可复现的机制是 CRLF

- 位置：自测记录 §1.1 最后一段；`README.md:251` 未涉及，`.gitattributes:2-3` 也只提 CRLF（这点是对的）
- 我的复核（与开发结论一致的部分）：173 个历史 blob 全部首字节 `77 69`、前 4 KB 无 NUL、无三种 BOM；`build-client.mjs` 从首版 `94d6935` 到 `fdce362` 的 11 个历史版本，写盘一律 `fs.writeFileSync(clientPath, contents)` 无编码参数；`sync-esp-log.mjs` 从首版起就是 `writeFile(CLIENT_PATH, next, 'utf8')`；全仓再无第三个 `client.js` 写入方（其余 `client.js` 出现处都是读取或断言）。
- 我多发现的一条事实：历史里**恰好有 1 个**非 LF 的 `client.js` blob —— `aa9b38c0…`，**651442 字节**，即 `636388 + 15054` 个 CR；它只出现在 7 个 **orca checkpoint** 提交里（`16db510`/`7f109e1`/`cf0a1bb`/`4d6a109`/`034f5dd`/`64ba5f2`/`dde9c76`），**没有任何分支包含这些提交**（`git branch -a --contains` 全为空），main 历史里一个都没有。
- 而 651442 / 15054 CR 这个数字我**当场复现出来了**：在隔离仓里没有 `.gitattributes`、`core.autocrlf=true` 时 `git checkout` 一颗干净的 `client.js`，落盘就是 651442 字节 / cr=15054。即：可复现的损坏签名是**行尾**，来源是 `core.autocrlf=true` 的检出（或等价的编辑器存 CRLF），**不需要**任何 UTF-16 参与。
- 因此「UTF-16LE 没进过 git、只能来自本地工作副本」这个推断链成立，但把它具体归因为「编辑器存成 UTF-16LE」是**证据缺口**：库里唯一出现过的损坏形态是 CRLF，UTF-16LE 从未在任何字节里出现过。
- 建议：自测记录里把结论收敛成「根因查不到具体写入方；库内证据只能排到『git 侧与两个写盘脚本都清白』；可复现且与历史签名一致（651442/15054 CR）的机制是 `core.autocrlf=true` 检出 / 编辑器存 CRLF；UTF-16LE 仅存在于问题描述里，没有任何字节证据」。这不影响本卡要不要上锁，只影响后续是否有人按「UTF-16」去别处找错方向。

#### 建议 5 · `README.md:251` 的「回滚 `client.js` 不要用 `git restore`」在本卡之后已经不成立

- 位置：`README.md:251`
- 证据：在隔离仓（HEAD=`b49b25c`，卡片 `.gitattributes` 在位）里跑 `git -c core.autocrlf=true restore -- client.js` → 636388 字节、cr=0，**就是 LF**。原因正是本卡加的 `eol=lf`：`git restore` 走的就是 checkout 路径，属性决定了它落成 LF。
- 也就是说：这一行在同一个句子里先宣布「`eol=lf` 钉死」，又留下「restore 会按行尾规则重写」的旧警告，两者互相打架；照它做的读者会白绕一圈。
- 建议改成：「本卡之后 `git restore -- client.js` 是安全的（`eol=lf` 让它落成 LF）；过去出现噪声 diff 是因为当时没有这条规则」。（`docs/ARCHITECTURE.md:185` 那段「一个会咬人的坑」同样过期，但该文件被 `.gitignore` 的 `/docs/*` 排除、不属于本卡范围，另开卡处理。）

#### 建议 6 · `.gitattributes` 自己没被钉，`package.json` / `package-lock.json` 也没被钉

- 位置：`.gitattributes:1-8`
- 证据：隔离仓里 `git add -A` 打出 `warning: in the working copy of '.gitattributes', LF will be replaced by CRLF the next time Git touches it`；`git ls-files --eol package.json` → `attr/`（未指定）。
- 功能上无害（我实测过：把 `.gitattributes` 整个改成 CRLF，`git check-attr eol -- client.js/README.md` 仍返回 `lf`，守卫 3 条仍全绿——git 解析 gitattributes 时会吃掉行尾 CR），所以这只是「钉 LF 的文件自己不在规则里」的不一致。
- 建议：补 `.gitattributes text eol=lf`（一行）。`*.json` 是否要钉属于建议 7 的全仓策略讨论，单独决定。

#### 建议 7 · 自测记录 §七.2 的影响面说法与实测不符（`index.js`、`host/**` 其实已被钉住）

- 位置：自测记录 §七 第 2 条「`.gitattributes` 只覆盖本卡点名的 5 类。`index.js`、`host/**` 等仍在 `autocrlf` 管辖下」
- 证据：`*.js` / `*.mjs` 这种**不带斜杠**的模式在 gitattributes 里按 basename 全仓匹配，实测 `git check-attr text eol` 对 `index.js` 返回 `text: set / eol: lf`，对 `host/rpc.js` 同样 `set / lf`，对 `test/client.test.mjs` 同样 `set / lf`。真正没钉的只有 `package.json`、`package-lock.json`、`.gitignore`、`cordis.patch.yml`、`.gitattributes`、`icon.svg`、`docs/*.png`。
- 影响：影响面比记录里写的**更大**（对本卡是好事），但记录与实现不一致会误导下一个评审/下一个卡的范围判断。建议更正记录，并把「剩哪些没钉」列全。

---

## 三、复核记录（实跑命令与输出摘要）

### 0. 环境与前置

- `git status --porcelain` → 恰好 4 项：` M README.md`、` M scripts/build-client.mjs`、`?? .gitattributes`、`?? test/encoding.test.mjs`；`git diff --quiet client.js` 退出码 0。
- `node --version` → `v24.15.0`；`git --version` → `2.54.0.windows.1`；`git config --show-origin core.autocrlf` → `E:/Program Files/Git/etc/gitconfig  true`（本机全局 `autocrlf=true`，与开发自述一致）。
- `git ls-files | wc` → 179 个跟踪文件；`git ls-files --eol | grep -E 'i/crlf|i/mixed'` → **0**（索引侧全 LF）。
- `git ls-files --eol | grep 'w/crlf'` → **174**：本工作区绝大多数文件已是 `i/lf w/crlf attr/text eol=lf`，即「规则生效前就已检出的旧 CRLF 工作副本」。`w/lf` 只有 3 个文本文件：`README.md`、`client.js`、`scripts/build-client.mjs`（后两个正是本卡改动/被构建归一化的）。

### R1 · 历史 blob 逐字节扫描（对应必须核的点 1）

```
git rev-list --all -- client.js | wc -l            → 181 个提交
git rev-parse <c>:client.js 去重                    → 173 个唯一 blob
逐个 git cat-file blob 落盘后读字节：
  首字节 77 69（"wi"）    : 173 / 173
  前 4 KB 含 NUL          : 0
  三种 BOM（utf8/utf16le/utf16be）: 0
  尺寸区间                : 9698 ~ 651442
  含 CRLF 的 blob          : 1  ← aa9b38c0…（651442 字节），只出现在 7 个 orca checkpoint 提交
```

结论：UTF-16LE 与任何 BOM 从未进入 git；唯一的非 LF 形态是被 checkpoint 捕获过一次的 CRLF 工作副本（651442 = 636388 + 15054）。

### R2 · 两个写盘点的历史版本（对应点 1）

```
11 个历史版本的 scripts/build-client.mjs（94d6935 → fdce362）逐一 git show + 过滤：
  全部为 fs.writeFileSync(clientPath, contents)，无编码参数
scripts/sync-esp-log.mjs 首版 ed56cf7 与当前版本：
  readFile(ESP_LOG_SOURCE,'utf8') / readFile(CLIENT_PATH,'utf8') / writeFile(CLIENT_PATH, next, 'utf8')
全仓 grep writeFileSync|writeFile(|createWriteStream|client.js：
  client.js 的写入方只有这两处；其余均为读取/断言
```

### R3 · 变异验证（对应点 5；每次做完即从备份逐字节还原，并打印 `git hash-object`）

用例执行方式：`node --test --test-isolation=none test/encoding.test.mjs`（必须带 `--test-isolation=none`；不带它 node 会 fork 子进程，在本沙箱报 `spawn EPERM`）。

| # | 变异 | 结果 | 是否只红对应一条 |
|---|---|---|---|
| M1 | `client.js` → UTF-16LE+BOM（1254312 字节，`ff fe 77 00`） | 用例 1 🔴（`client.js 带 utf16le BOM`） | ✅ |
| M2 | `client.js` → CRLF（651442 / cr=15054） | 用例 1 🔴（`client.js 含 CRLF…`） | ✅ |
| M2b（我补） | `client.js` → 仅 UTF-8 BOM（636391，`ef bb bf`） | 用例 1 🔴（`client.js 带 utf8 BOM`） | ✅ |
| M3 | `client-src/lib/text.js` 加 UTF-8 BOM | 用例 2 🔴（`这些源码带了 BOM：client-src/lib/text.js (utf8)`） | ✅ |
| M3b（我补） | `host/esp-log.js` 加 UTF-8 BOM | **3 条全绿**（`pass 3 / fail 0`） | ❌ 见建议 2 |
| M4 | `.gitattributes` 删 `client.js text eol=lf` | 用例 3 🔴，但 `git check-attr eol -- client.js` 仍为 `lf` | ⚠️ 只红文本断言，行为未变（建议 3） |
| M5（我补） | `.gitattributes` 把该行改成 `eol=crlf` | 用例 3 🔴，但 `git check-attr eol -- client.js` 仍为 `lf` | ⚠️ 同上 |
| M6（我补） | 去掉 `build-client.mjs:422` 的显式 `'utf8'` | **3 条全绿**，构建输出不变 | ❌ 见建议 4 |

还原核对：`.gitattributes` `1bba5fbf…`、`test/encoding.test.mjs` `3b22f051…`、`README.md` `a2d97763…`、`scripts/build-client.mjs` `40d9c822…`、`client.js` `5fa1a745e4000ee8a61b1fa2d450a15e52a1fbea`（= `HEAD:client.js`），与改动前备份的 sha256 逐一相等。

### R4 · 两态验证（对应点 6）

**前置说明（重要）**：真工作区里 `git checkout -- …` 被沙箱拒绝——`fatal: Unable to create '…/.git/worktrees/client-encoding-guard/index.lock': Permission denied`（与开发自测记录 A0 的踩坑一致）。因此两态验证改在**隔离仓**做：用 `Copy-Item -Recurse` 复制仓库 `.git` 到 `%TEMP%\encguard-review\clone2`（同 commit `b49b25c`、同 blob `5fa1a745`、同全局 `core.autocrlf=true`），所有写操作只发生在临时目录；每轮都先 `Remove-Item client.js` 再 `git checkout -f` 强制重出一份，避免「文件本来就在」的假阳性。

```
A 无 .gitattributes，autocrlf=true   → client.js 651442 字节  cr=15054  （= 历史 blob aa9b38c0 的尺寸签名）
B 无 .gitattributes，autocrlf=false  → client.js 636388 字节  cr=0
C 卡片 .gitattributes 在位，autocrlf=true  → 636388 字节 cr=0 ；ls-files --eol: i/lf w/lf attr/text eol=lf
D 卡片 .gitattributes 在位，autocrlf=false → 636388 字节 cr=0
D 之后 node scripts/build-client.mjs → client.js generated regions already up to date
    status --porcelain client.js == '' ；hash-object == 5fa1a745…
```

即：**属性在位后，两种 `autocrlf` 都直接落 LF，构建幂等、无 diff**——与开发的说法 3 一致；同时证明了「噪声 diff」的物理来源就是 A 那一步（无属性 + `autocrlf=true` 的检出）。

```
噪声 diff 复现（A 状态 + 用 autocrlf=false 的视角读）：
  git -c core.autocrlf=false diff --numstat -- client.js  → 15054  15054  client.js
  git -c core.autocrlf=false status --porcelain client.js → ' M client.js'
  git -c core.autocrlf=true  status --porcelain client.js → ''        ← 同样是 CRLF 工作副本，autocrlf 视角下反而干净
```

补注：原卡描述的「约 500 行噪声 diff」在本环境无法复现——整文件 CRLF 在 `autocrlf=false` 视角下是 **15054/15054** 行，不是 500 行。500 这个数字对应的具体形态（很可能是局部区域）已不可考，但「行尾噪声」这个机制成立（见建议 4）。

### R5 · 点 7（CI / 新检出顺序风险）实测

在隔离仓里造出「规则生效前就已检出的 CRLF `client.js`」，然后**只**跑用例（不先构建）：

```
copy 卡片 .gitattributes + test/encoding.test.mjs + 卡片 build-client.mjs
node --test --test-isolation=none test/encoding.test.mjs
  ✖ client.js 工作区副本无 BOM、无 NUL、不用 CRLF
     AssertionError: client.js 含 CRLF：工作区副本被 core.autocrlf 写成了 CRLF，跑 node scripts/build-client.mjs 会按 LF 重写
  ✔ client-src/** 与 scripts/** 的源文件无 BOM
  ✔ .gitattributes 钉住 client.js 与源码文本为 LF      → pass 2 / fail 1
先跑 node scripts/build-client.mjs（输出 client.js normalized to UTF-8 / LF）再跑用例 → pass 3 / fail 0
```

结论见第四节「第 7 点」。

### R6 · `.gitattributes` 影响面（对应点 3）

```
git check-attr text eol --
  client.js            text: set  eol: lf        ← *.js 覆盖，卡片那行冗余
  index.js             text: set  eol: lf        ← 记录里说「未覆盖」，实际已覆盖
  host/rpc.js          text: set  eol: lf
  test/client.test.mjs text: set  eol: lf
  README.md            text: set  eol: lf
  locale/zh-CN.json    text: set  eol: lf        ← locale 实际文件是 en.json / zh.json，pattern 命中
  package.json         text: unspecified  eol: unspecified
  package-lock.json    text: unspecified  eol: unspecified
  .gitattributes       text: unspecified  eol: unspecified
  cordis.patch.yml     text: unspecified  eol: unspecified

对既有 CRLF 检出：
  git ls-files --eol client.js → i/lf  w/crlf  attr/text eol=lf   （属性已生效，但盘上仍是 CRLF）
  git status --porcelain      → 只剩本卡 4 项              ← 加规则本身不产生任何全仓 diff
  git checkout -- .           → 全部转成 w/lf，status 仍只有本卡 4 项（静默归一化，无 diff）
  git add --renormalize .     → 只 staged 了 scripts/build-client.mjs（本卡已改的那个）
  git add -A                  → 只 staged 本卡 3 个文件；warning: '.gitattributes' LF 会被下次 touch 换成 CRLF
正常提交路径：把已 CRLF 的 client-src/lib/text.js 追加一行 CRLF 再 git add
  → staged blob 850 字节 cr=0（干净过滤器把它折成 LF），另有 warning: CRLF will be replaced by LF
```

即：规则**不会**给正常提交制造噪声，反而把 CRLF 编辑静默折成 LF；副作用只是「旧 CRLF 工作副本会在下次 checkout/构建时被改成 LF（无 diff）」。

### R7 · 守卫用例本身（对应点 4）

- 用例 1（`test/encoding.test.mjs:32-42`）：读的是**工作区文件**（`:33 readBytes('client.js')`，路径来自仓库根），因此它反映的是「这台机器盘上现在长什么样」，不是「仓库里存的是什么」。→ 对「刚 checkout 未构建」的机器会**误报红**（R5 已复现）。这是设计选择而非 bug，但值得在用例标题/失败文案里说清「这是工作副本级断言，修法是构建或 checkout 一次」——失败文案其实已经写了修法，只是对 BOM 场景给了错误的修法（建议 1）。
- 用例 2（`:44-54`）：全量遍历 41 个文件（`client-src` 36 + `scripts` 5，我数过），耗时 5.9~11 ms，成本合理；覆盖率**漏 `host/**`（44 个 .js）**（建议 2）。
- 用例 3（`:58-74`）：解析文本后要求 5 个 pattern 各带 `text` + `eol=lf`。这**属于锁实现细节**（M4/M5 证明行为不变而用例照红），建议改行为断言（建议 3）。用例 3 的两处细节都对：`.split('\n')` 后 `trim()`，所以 `.gitattributes` 自身是 CRLF 也不误伤（我实测过，3 条仍全绿）。
- 复用关系写得对（`:56-57` 注释指向 `client-src-drift` / `esp-log-drift`），确实没有重复实现同样的断言。

### R8 · 全量回归与产物一致性（对应点 8）

| | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| 基线 `b49b25c`（我在真工作区把 `README.md`/`build-client.mjs` 用 `git show b49b25c:` 写回基线字节、移走两个新文件后跑） | 743 | 739 | 4 | ①`architecture: the documented L0 list matches the real core` ②`client.js embeds an exact copy of host/esp-log.js` ③`locale metadata is complete in English and Chinese and points at the detail document` ④`docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` |
| 本卡改动（最终态，全部变异还原后重跑） | 746 | 742 | 4 | **同样 4 项，同名同数** |

- 新增 = 746 − 743 = **3**，恰好等于 `test/encoding.test.mjs` 的 3 条，且 3 条全绿。
- `docs/DETAIL.md must exist` 在基线也红——该文件被 `.gitignore` 的 `/docs/*` 排除，属既有失败，与本卡无关。
- 最终态跑 `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`git hash-object client.js` = `5fa1a745e4000ee8a61b1fa2d450a15e52a1fbea`，与 `git rev-parse HEAD:client.js` **完全相同** → `client.js` 内容零改动成立。

### R9 · 四条铁律（对应点 9）

- **改动最小**：`git diff --stat` = `README.md` +1/−0（1 行）、`scripts/build-client.mjs` +4/−2，新增 2 个文件。生成逻辑（`renderRegion`/`buildClient`/`inspectClientBundle`）一行未动，我比对过 `build-client.mjs:168-412` 与基线一致（diff 只落在 `414-424` 的 CLI 分支）。
- **注释只讲为什么**：`build-client.mjs:420-421` 两行讲的是「为什么生成区没变也要写回」（工作副本可能被写成 CRLF/BOM，字节脏就是脏），不是复述代码；`.gitattributes:1-3` 讲的是为什么不做全仓 `text=auto`；`test/encoding.test.mjs:10,56-57` 讲的是为什么必须读字节、为什么不重复实现 drift 断言。符合。
- **无范围外改动**：`git status` 只有 4 项；`client-src/**`、`host/**` 零改动（我临时加过 BOM/改过一行的文件都已逐字节还原，`git hash-object` 等于索引 blob）；`client.js` 零改动（blob 相等）。
- **`.gitattributes` 里中文注释的编码**：357 字节，严格 UTF-8 解码通过（`New-Object System.Text.UTF8Encoding($false,$true)` 不抛异常），无 BOM、无 NUL、`cr=0`（LF）。**请注意**：用 PowerShell 5.1 的 `Get-Content` 直接看会显示成 `鍙拤鏋…` 之类的乱码，那只是控制台代码页（GBK）的问题，文件本身是好的——我一开始就是被这个假象绊了一下，用 `[System.IO.File]::ReadAllBytes` + 严格 UTF-8 解码复核过。
- 一处小风格问题（不计入建议）：`build-client.mjs:423` 把三元表达式塞进一行 `console.log`，约 150 列，比仓库其余代码的风格长；仓库没有 lint 配置，不影响运行。

---

## 四、对上卡三个问题的独立结论

**第 2 点（build 写回副作用）**：副作用可控，**不掩盖真实漂移**。

- 真实漂移仍会报出来：我在 `client.js` 的 `@client-src:lib/i18n` 区注入一行，构建输出 `client.js rebuilt: lib/i18n` 并把产物改回 `5fa1a745…`——`changed` 是逐 region 用**归一化后**的文本比 `current.join('\n') !== rendered.join('\n')`（`build-client.mjs:400`），行尾之外的真实差异跑不掉。
- 「生成区没变但字节不同」只在三种情况下触发：工作副本是 CRLF（`replace(/\r\n/g,'\n')` 让 `contents` 与原文不等）、末尾换行/空白以外无差异时的行尾归一、以及非法 UTF-8 字节能被 `'utf8'` 解码成 `U+FFFD` 导致文本不等。**BOM 与 UTF-16 不在其中**（见建议 1），这是唯一实质缺口。
- 文案变化没有消费者：全仓搜 `already up to date` 只命中 `scripts/build-client.mjs:418`、`scripts/sync-esp-log.mjs:76`、README 与自测记录；仓库**没有 CI 配置**（`.github` 不存在，根目录只有 `cordis.patch.yml`）；`package.json` 的 `scripts` 只有 `test`，没有 build 钩子；唯一依赖构建「行为」的 `test/client-src-drift.test.mjs` 是直接 `import { buildClient }` 调函数（`test/client-src-drift.test.mjs:6`），完全不走 CLI 分支，所以既不吃文案也不受写盘影响。
- 唯一需要留意的行为变化：今后在 `autocrlf=true` 的机器上，**跑构建等于顺手把 `client.js` 的工作副本归一化并写盘**（哪怕生成区没变）。这是本卡想要的，但它让「构建」多了一层「修工作副本」的职责——建议 1 的报错路径正是为了不让这层职责在 BOM 场景下假装成功。

**第 7 点（CI / 新检出顺序风险）**：**可接受，不需要为它改设计，但建议在 README 里加一句顺序说明**。

- 结论依据（R5 实测）：只有当机器上存在「`.gitattributes` 生效之前就已 checkout 的 CRLF `client.js`」时，先 `npm test` 才会红 1 条（用例 1），且**只红那 1 条**；先跑构建就绿。规则在位之后检出的机器，两种 `autocrlf` 都直接是 LF，顺序无关。
- 现实窗口很小：`.gitattributes` 随提交一起到达，`git checkout -- client.js`（或任何一次构建）就自愈；本机当前就是这种情况（179 个文件里 174 个还是 CRLF 工作副本，只有 `client.js` 因为被构建/检出过而是 LF）。
- 残留风险是「诊断体验」而非正确性：失败文案让用户「跑 node scripts/build-client.mjs」，对 CRLF 有效、对 BOM 无效（建议 1），所以真正要补的是错误信息，不是测试逻辑。

**要不要全仓重规范化**：**本卡不做，我同意开发的判断，但建议另开一张「全仓行尾策略」卡**。

- 实测依据：`git add --renormalize .` 在**174 个文件仍是 CRLF 工作副本**的仓库里只 staged 了 1 个文件（本卡已改的 `build-client.mjs`），索引侧 179 个文件本来全 `i/lf`、0 个 `i/crlf`/`i/mixed` → 行尾归一化带来的变更是 **0 个文件**，「会引爆一次全仓提交」的担心不成立。
- 但仍不建议在本卡顺手做：`*.js`/`*.mjs`/`*.md`/`locale/*.json` 其实已经覆盖了 179 个里的大部分（记录里对它范围的低估见建议 7），剩下 `package.json`、`package-lock.json`、`cordis.patch.yml`、`.gitignore`、`.gitattributes` 自己 5 个没钉——现在这个状态是「半锁」，最容易让人误判。另开卡一次性换成 `* text=auto` + 显式二进制声明，同样用上面这条命令复核 0 变更即可。

---

## 五、未覆盖项与剩余风险

1. **UTF-16LE 的根因没查清**（与开发一致）：库内证据只到「从未进 git、两个写盘点从未写非 UTF-8」；我补了一条 —— 唯一出现过的损坏形态是 CRLF（651442/15054），可复现的机制是 `autocrlf=true` 检出。具体是哪台机器、哪一次、什么工具，仍无记录可查（建议 4）。
2. **构建不能修 BOM / UTF-16**（建议 1）：守卫会红，但「跑构建」这条修复指引对这两类无效；UTF-16LE 还会抛一条误导性的 `missing marker for region lib/i18n`。
3. **`host/**` 不在 BOM 扫描范围**（建议 2）：`host/esp-log.js` 带 BOM 会被 `sync-esp-log.mjs` 原样内联进 `client.js` 中部，三条断言都抓不到。
4. **单 `\r`（CR-only）不在任何断言里**：`bytes.includes(CRLF)` 只抓成对的 CRLF；一个 CR-only 的 `client.js` 守卫会绿，但构建会因为找不到 region 标记而抛错。极端场景，仅登记。
5. **用例 3 锁文本而非行为**（建议 3），**显式 `'utf8'` 没有任何守卫**（M6 全绿，建议 5 的补充）。
6. **两态验证在隔离仓完成**：真工作区的 `git checkout --` / `git stash` 被沙箱拒绝（`index.lock` 权限），所以 A/B/C/D 四态是在 `Copy-Item -Recurse .git` 复制出的隔离仓里跑的（同 commit、同 blob、同全局 `autocrlf=true`）。凡涉及「工作区是否真的会被改」的结论，我同时用了 `git ls-files --eol`（读文件真实字节）和 `/F` 字节计数两路交叉验证，避免只信单一口径。
7. **未验证真实 CI**：仓库没有 CI 配置，第 7 点的结论是「本机 + 隔离仓复现」得出的，不是从某个真实流水线读出来的。
8. **4 项基线失败原样在树上**，其中 `client.js embeds an exact copy of host/esp-log.js` 是真实内容漂移（非行尾），修它要改 `client.js`，在本卡边界之外，未动。

---

## 六、临时改动与还原凭证

| 对象 | 临时做过什么 | 还原后 `git hash-object` / sha256 |
|---|---|---|
| `client.js` | M1 UTF-16LE+BOM、M2 CRLF（并跑构建归一化）、M2b UTF-8 BOM、注入 region 漂移 | `5fa1a745e4000ee8a61b1fa2d450a15e52a1fbea`（= `HEAD:client.js`），sha256 `9C96E396…E8BE6409` |
| `client-src/lib/text.js` | M3 加 UTF-8 BOM | `7c49376712172823f112ada673c83332646d8082`（= 索引 blob） |
| `host/esp-log.js` | M3b 加 UTF-8 BOM | `e9c0d2f7a32ee860f141e8c42dba6560d7e460c3`（= `HEAD:host/esp-log.js`） |
| `.gitattributes` | M4 删行、M5 改 `eol=crlf`、CRLF 化测试 | `1bba5fbfa55dd510202f5d4a6e071e4e1e97b5f5`，sha256 `565C1E8D…5C3879CB` |
| `test/encoding.test.mjs` | 无变异，仅备份/还原 | `3b22f0514326ada912e8dccd16ff0e96e2c37004` |
| `scripts/build-client.mjs` | M6 去掉 `'utf8'`；基线回归时替换成 `b49b25c` 版本 | `40d9c8224286e2e40f85da30bd7fad48154eec1b`，sha256 `7B00B835…C85405C9B` |
| `README.md` | 基线回归时替换成 `b49b25c` 版本 | `a2d97763473af89685ae010ae2604fb0abbb6319`，sha256 `1B74BA09…D65B0701D` |
| 隔离仓 `%TEMP%\encguard-review\clone2` | 两态/噪声 diff/顺序风险实验的载体 | 全部在临时目录，未触碰真仓库索引；实验后已删除 |

最终 `git status --porcelain`：

```
 M README.md
 M scripts/build-client.mjs
?? .gitattributes
?? test/encoding.test.mjs
```

与评审开始时的状态逐字节一致（5 个受保护文件的 sha256 与 `git hash-object` 均与开工前备份逐一相等）。评审未修改任何产品代码。
