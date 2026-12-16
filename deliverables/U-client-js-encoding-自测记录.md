# U-client-js-encoding · 自测记录（评审后修订版 v2）

- 任务卡：钉死 `client.js` 的编码与行尾策略，防止「噪声 diff」复发
- 分支 / 基线：`client-encoding-guard` @ `b49b25c`
- 角色：全栈开发工程师 寇豆码
- 评审报告：`deliverables/U-client-js-encoding-评审报告.md`（0 阻断，7 条建议）
- 本版结论：7 条建议**全部处理**（5 条必修 + 2 条低成本建议），`npm test` 747 tests / 743 pass / 4 fail，失败项与基线同名同数。

---

## 一、评审 7 条的改法与验证

| # | 评审问题 | 本版改法 | 验证 |
|---|---|---|---|
| 1（必修） | README 的「跑一次构建就归一化」对 BOM/UTF-16 不成立：UTF-8 BOM 时构建报 `already up to date`、UTF-16 时抛误导性的 `missing marker for region lib/i18n` | ① `scripts/build-client.mjs` 在 CLI 分支加字节前置判定 `assertClientIsUtf8Text`，命中 `ef bb bf` / `ff fe` / `fe ff` 或含 NUL 就**直接抛明确错误** `client.js 不是 UTF-8 文本（检测到 …）：构建不会修编码问题。先用 git restore -- client.js 从 git 取回快照…`；② README 与本文改成「行尾 / BOM / UTF-16」三分情况，各写清怎么发现、怎么修 | 变异 M4（UTF-8 BOM）与 M5（UTF-16LE+BOM）实测报错原文见 §3；BOM 下文件不再被误判成「已是最新」，UTF-16 下也不再是 `missing marker` |
| 2（必修） | BOM 扫描只扫 `client-src` + `scripts`，`host/esp-log.js` 带 BOM 会被 `sync-esp-log.mjs` 原样内联进 `client.js` **中部**，三条断言全绿 | 扫描范围改成 `client-src` + `scripts` + `host`（全量）+ 根 `index.js`（41 → 86 个 `.js`/`.mjs`），并在用例里断言 `CLIENT_REGIONS` 每个来源与 `ESP_LOG_SOURCE` **都落在扫描集内**，以后新增 region 漏扫会直接红 | 变异 M7（给 `host/esp-log.js` 加 UTF-8 BOM）→ 用例 2 🔴；还原后 `hash-object` 回到 `e9c0d2f7…` |
| 3（必修） | 用例 3 锁的是 `.gitattributes` 文本，删掉冗余的 `client.js text eol=lf` 行行为不变却照红 | 改成**行为断言**：用 `git check-attr text eol -- <样本>` 读「实际生效的属性」，样本 `client.js`、`index.js`、`scripts/build-client.mjs`、`host/rpc.js`、`test/encoding.test.mjs`、`README.md`、`locale/en.json`、`.gitattributes`，逐个断言 `text: set` / `eol: lf` | M9（删掉 `*.js text eol=lf` 一行，行为真的变了）→ 用例 3 🔴；M10（删掉冗余的 `client.js` 行）、M11（把该行改成 `eol=crlf`）→ **全绿**，与评审的 `check-attr` 实测一致（见 §5） |
| 4（必修） | 评审 M6：去掉写盘的显式 `'utf8'`，四条用例照样全绿 | 补一条**源码级**断言 `build-client.mjs 写 client.js 时显式指定 utf8`：源码里与写 `clientPath` 的 `fs.writeFileSync(...)` 恰好 1 处，且带 `'utf8'`。为什么只能用源码级：Node 对 string 的默认写盘编码本来就是 `utf8`，参数有无在运行时**不可观测**（M8 实测构建输出与产物完全一致），行为断言在这个需求上必然守空 | M8（字节级去掉 `'utf8'`，不动行尾/不引入 BOM）→ 用例 4 🔴，且构建输出仍是 `already up to date`（正好证明行为手段抓不到） |
| 5（必修） | README 里「回滚 `client.js` 不要用 `git restore`」在本卡之后已不成立（`eol=lf` 下 `git restore` 落盘就是 LF） | 改成准确说法：「本卡之后 `git restore -- client.js` 是安全的（`eol=lf` 让它落成 LF）；历史上出现整文件噪声 diff 是因为当时没有这条规则」，并把它写进 BOM/UTF-16 的**修法**里（`git restore` 现在是首选修复动作） | 评审 R4 与本人 §6 的两态验证：`.gitattributes` 在位时 `autocrlf=true` / `false` 检出的都是 636388 字节、`cr=0` |
| 6（建议） | `.gitattributes` 自己没被钉 | 补一行 `.gitattributes text eol=lf` | `git check-attr text eol -- .gitattributes` → `set` / `lf`；并被用例 3 的样本覆盖，实测 🔴→🟢 依赖这一行（删掉它 → 用例 3 红，见 §5 的 172/7 统计口径） |
| 7（建议） | 自测记录 §七.2 说「`index.js`、`host/**` 未覆盖」，与 `git check-attr` 实测不符 | 按实测重写覆盖范围：`*.js` / `*.mjs` / `*.md` 是不带斜杠的模式，按 basename **全仓**匹配，`index.js`、`host/**`、`test/**` 早已被钉住 | 全量实测：179 个跟踪文件里 **172 个 `eol: lf`**，未钉的 **7 个**见 §7 |

> 说明：评审的「建议 4」（根因叙述缺证据）不在本卡必修清单里，但它指出我上一版把「编辑器存成 UTF-16LE」写成了结论，属于**不准的描述**，本版一并收敛（§2 第 1 条）。

---

## 二、三个问题（修订后的答案）

### 1. 当初为什么会出现 UTF-16LE？——**查不到具体写入方；库内证据只到「git 侧与两个写盘脚本都清白」**

- 173 个历史 `client.js` blob（181 个提交）逐字节扫过：**全部**首字节 `77 69`（`window.`），前 4 KB 无 NUL，三种 BOM 一个都没有。**UTF-16LE 从未在任何字节里出现过**。
- 写入方全仓只有两处：`scripts/build-client.mjs` 自 `94d6935` 起的 11 个历史版本一律 `fs.writeFileSync(clientPath, contents)`（无编码参数，Node 默认 `utf8`）；`scripts/sync-esp-log.mjs` 自首版就是 `writeFile(CLIENT_PATH, next, 'utf8')`。
- 唯一出现过的**非 LF** 形态：blob `aa9b38c0…`，651442 字节（= 636388 + 15054 个 CR），只出现在 7 个 **orca checkpoint** 提交里（`16db510`/`7f109e1`/`cf0a1bb`/`4d6a109`/`034f5dd`/`64ba5f2`/`dde9c76`），没有任何分支包含它们。这个签名**可复现**：没有 `.gitattributes` + `core.autocrlf=true` 检出，落盘就是 651442 / cr=15054。
- 结论收敛为：**根因查不到**；可复现且与历史签名一致的机制是 `core.autocrlf=true` 的检出（或等价的编辑器存 CRLF）；**UTF-16LE 只存在于问题描述里，没有任何字节证据**，不再断言「某编辑器存成 UTF-16LE」。

### 2. 现在为什么不会再产生？

1. 写盘**显式** `'utf8'`（`scripts/build-client.mjs`）；
2. 读入/拼接链路一律 `\r\n` → `\n` 归一（`renderRegion`、`splitClientBundle`、`buildClient` 三处），产物只可能是 LF；
3. 生成区没变但**原始字节不同**也写回 → 行尾问题跑一次构建就自愈；
4. 产物带 BOM / UTF-16 时构建**明确报错**（不再静默「已是最新」或抛 `missing marker`）；
5. `.gitattributes` 把产物与源码文本钉成 `text eol=lf`，检出即 LF；
6. 四条守卫用例：`client.js` 字节级三断言、内联源 BOM 扫描（含 `host/**`）、`.gitattributes` **行为**断言、写盘编码显式断言。

### 3. 怎么保证换台机器、换个 `core.autocrlf` 都不复发？

`.gitattributes` 在位后，`autocrlf=true` 与 `false` 两种设置检出 `client.js` 都是 636388 字节 / `cr=0`，构建幂等、`git status --porcelain client.js` 为空（§6 实测）。即便工作副本被写坏，也有明确的发现路径（用例红灯）与修复路径（§3）。

---

## 三、BOM / UTF-16 进来时，怎么发现、怎么修（本版必答）

| 症状 | 怎么发现 | 构建的反应 | 怎么修（可行） |
|---|---|---|---|
| 行尾变成 CRLF | `test/encoding.test.mjs` 用例 1 红（`client.js 含 CRLF…`）；`git diff` 出现整文件噪声 | **能修**：输出 `client.js normalized to UTF-8 / LF`，写回归一化结果，`git status` 为空 | `node scripts/build-client.mjs`（一条命令） |
| `client.js` 带 UTF-8 BOM（636391，`ef bb bf`） | 用例 1 红（`client.js 带 utf8 BOM…`） | **修不了**：`Error: client.js 不是 UTF-8 文本（检测到 utf8 BOM）：构建不会修编码问题。先用 git restore -- client.js 从 git 取回快照（或手动转成无 BOM 的 UTF-8），再重跑本轮构建`（exit 1，文件原封不动） | `git restore -- client.js` 取回快照（或显式转码去掉 BOM），再重跑构建 |
| `client.js` 是 UTF-16LE/BE（1254312，`ff fe 77 00`） | 用例 1 红（`client.js 带 utf16le BOM` / `含 NUL 字节`） | **修不了**：`Error: client.js 不是 UTF-8 文本（检测到 utf16le BOM）…`（**不再**是 `missing marker for region lib/i18n`） | 同上：`git restore -- client.js`，或手动以 UTF-8 无 BOM 重写该文件 |
| 被内联的源文件带 BOM（如 `host/esp-log.js`） | 用例 2 红（`这些源文件带了 BOM，会被原样内联进 client.js：host/esp-log.js (utf8)`） | 构建不会主动报 BOM（`sync-esp-log.mjs` 读它时也不剥），所以 BOM 会落在 `client.js` **中部**、首字节断言抓不到——这正是必须扫 `host/**` 的原因 | `git restore -- host/esp-log.js`（或去掉该文件的 BOM）后重跑 `node scripts/sync-esp-log.mjs` 再构建 |

要点：**行尾是机器能自修的，编码不是**。发现手段统一是 `npm test`（`test/encoding.test.mjs`）；修复动作行尾是「跑构建」，BOM/UTF-16 是「从 git 取回或显式转码」。README 里就是照这三档写的。

---

## 四、改动清单（当前态）

| 文件 | 性质 | 改了什么 | `git hash-object` |
|---|---|---|---|
| `.gitattributes` | 新增 | 6 条规则：`client.js`、`*.mjs`、`*.js`、`*.md`、`locale/*.json`、`.gitattributes`，全部 `text eol=lf`；注释只讲「为什么不做全仓 `* text=auto`」 | `f700c2745732e44f857bf639d4a160ae4bb21feb` |
| `scripts/build-client.mjs` | 修改（CLI 分支） | ① `assertClientIsUtf8Text`：读盘后按字节判 BOM/NUL，命中即抛明确错误；② 读盘改 `readFileSync(clientPath)` + `bytes.toString('utf8')`；③ 写盘显式 `'utf8'`；④ 写回条件 `changed.length === 0 && contents === current`（字节脏也写回）。**生成/拼接/seam 逻辑一行未动** | `4dc330aec9d3d6949e531c1b40fc290e9fbb05bd` |
| `test/encoding.test.mjs` | 新增 | 4 条用例：字节守卫、内联源 BOM 扫描（81 个文件 + 覆盖断言）、`.gitattributes` 行为断言（`git check-attr`）、写盘编码显式断言 | `1d0145b64561e2c0c10e600525408c7b5af69534` |
| `README.md` | 修改（架构小节 +1 条） | 产物编码/行尾策略、三分情况修复指引、`git restore` 的准确说法 | `9f90f4ca748037ea8228733e5e06e1339515473c` |

`client.js` 内容零改动：全程 `git hash-object client.js` = `5fa1a745e4000ee8a61b1fa2d450a15e52a1fbea` = `git rev-parse HEAD:client.js`。`client-src/**`、`host/**` 逻辑零改动。

### README 最终文字（三分情况指引）

> 构建产物的编码与行尾已钉死：`scripts/build-client.mjs` 按 UTF-8 / LF 显式写出 `client.js`；`.gitattributes` 把产物与源码文本锁定为 `text eol=lf`（`*.js`、`*.mjs`、`*.md`、`locale/*.json` 按文件名全仓匹配，`index.js`、`host/**`、`test/**` 都在内，`.gitattributes` 自身也在）；`test/encoding.test.mjs` 按字节守卫工作副本无 BOM、无 NUL、不含 CRLF。
>
> 产物写坏了怎么修，按三种情况分：① 行尾（工作副本是 CRLF，`git diff` 出现整文件噪声）——跑一次 `node scripts/build-client.mjs` 就归一回 LF；② UTF-8 BOM、③ UTF-16——构建**修不了**编码，会直接报 `client.js 不是 UTF-8 文本（检测到 … BOM）`，要用 `git restore -- client.js` 从 git 取回快照（或手动转成无 BOM 的 UTF-8）再重跑构建。发现方式都是 `npm test` 里 `test/encoding.test.mjs` 那条约红；`.gitattributes` 生效之前就已检出的旧工作副本会先红一次，跑一次构建或 `git restore` 即自愈。本卡之后 `git restore -- client.js` 是安全的（`eol=lf` 让它落成 LF）；历史上出现整文件噪声 diff 是因为当时没有这条规则。

---

## 五、守卫用例的四条形态（为什么这么写）

1. **用例 1**「`client.js` 工作区副本无 BOM、无 NUL、不用 CRLF」：读**原始字节**断言（用 `'utf8'` 读会把 BOM 藏成 U+FEFF、坏字节变成 U+FFFD）。它断言的是「这台机器盘上现在长什么样」，所以对「`.gitattributes` 生效前就已检出、还没构建」的旧工作副本会红一次——这是有意的体检，失败文案直接给修法。
2. **用例 2**「会被内联进产物的源文件无 BOM」：`client-src` + `scripts` + `host` 全量 + 根 `index.js`（86 个 `.js`/`.mjs`，约 12 ms）。另加两条覆盖断言：`CLIENT_REGIONS` 的每个 `file`、以及 `ESP_LOG_SOURCE`，都必须出现在扫描集里——以后新增 region 忘了扩目录会直接红，而不是漏成空锁。
3. **用例 3**「`.gitattributes` 对产物与源码文本真实生效」：跑 `git check-attr text eol -- <样本>` 断言实际生效值，**不看文件里有没有某行字**。实现上因为沙箱不让子进程接管道（`spawn EPERM`），改用 `spawnSync` 把 git 的 stdout 写进临时文件再读回（`stdio: ['ignore', fd, 'ignore']`），跑完删除。
4. **用例 4**「`build-client.mjs` 写 `client.js` 时显式指定 utf8」：读源码，断言「写 `clientPath` 的调用恰好 1 处且带 `'utf8'`」。这是**唯一**可行的形态：Node 默认写盘编码本来就是 `utf8`，去掉参数后运行时与产物完全一致（M8 实测），行为断言只能守空。锁的是「显式」这个需求本身，不是排版。

**复用关系**：构建产物与 `client.js` 的一致性由 `test/client-src-drift.test.mjs`（生成区）与 `test/esp-log-drift.test.mjs`（`@esp-log` 块 + sha256）覆盖，本用例文件不重复实现，注释里写明了。

---

## 六、变异表（必红 8 条 + 必绿 2 条对照）

每条变异做完即逐字节还原，并用 `git hash-object` 核对回到原 blob。

### 6.1 必须红

| # | 变异 | 实况 | 红的是哪条（失败信息） | 还原 |
|---|---|---|---|---|
| M1 | `client.js` → UTF-16LE+BOM | 1254312 字节，`ff fe 77 00` | 用例 1：`client.js 带 utf16le BOM：构建修不了编码问题，先 git restore -- client.js 取回快照再重跑构建` | hash `5fa1a745…` |
| M1′ | `client.js` → UTF-16BE+BOM | 首 4 字节 `fe ff 00 77` | 用例 1：`带 utf16be BOM…` | hash `5fa1a745…` |
| M2 | `client.js` → CRLF | 651442 字节 / cr=15054 | 用例 1：`client.js 含 CRLF：这类行尾问题跑 node scripts/build-client.mjs 会按 LF 重写` | 构建归一化 → hash `5fa1a745…` |
| M2b | `client.js` → 仅 UTF-8 BOM | 636391 字节 / `ef bb bf` | 用例 1：`client.js 带 utf8 BOM…` | hash `5fa1a745…` |
| M3 | `client-src/lib/text.js` 加 UTF-8 BOM | 首 3 字节 `ef bb bf` | 用例 2：`这些源文件带了 BOM，会被原样内联进 client.js：client-src/lib/text.js (utf8)` | 逐字节还原 |
| M7 | **`host/esp-log.js` 加 UTF-8 BOM** | 首 3 字节 `ef bb bf` | 用例 2：`…：host/esp-log.js (utf8)`（评审 M3b 当时 3 条全绿，现已补上） | hash `e9c0d2f7…` |
| M8 | 字节级去掉写盘显式 `'utf8'`（不引入 BOM） | `fs.writeFileSync(clientPath, contents)` | 用例 4：`AssertionError: 写盘调用没有显式编码：fs.writeFileSync(clientPath, contents)`（同时构建输出仍是 `already up to date`，证明行为手段抓不到） | hash `4dc330ae…` |
| M9 | 删掉 `.gitattributes` 的 `*.js text eol=lf` 一行 | `git check-attr eol -- index.js host/rpc.js` → 双双变 `unspecified`（行为真的变了） | 用例 3：`index.js 的 eol 不是 lf` | hash `f700c274…` |

### 6.2 必须**保持绿**（证明不再锁实现细节）

| # | 变异 | 结果 | 为什么 |
|---|---|---|---|
| M10 | 删掉冗余的 `client.js text eol=lf` 一行 | 4 条**全绿**（`git check-attr eol -- client.js` 仍为 `lf`，`*.js` 兜住） | 行为没变，用例不该红——这正是评审建议 3 要的效果 |
| M11 | 把 `client.js` 那行改成 `client.js text eol=crlf` | 4 条**全绿**（后出现的 `*.js` 规则覆盖它，`check-attr` 仍返回 `lf`） | 同上 |

### 6.3 构建行为（评审建议 1 的验证）

| 工作副本状态 | 构建输出 | 产物结果 |
|---|---|---|
| CRLF（651442） | `client.js normalized to UTF-8 / LF` | 636388 / cr=0，hash `5fa1a745…`，`git status` 空 |
| UTF-8 BOM（636391） | `Error: client.js 不是 UTF-8 文本（检测到 utf8 BOM）…`（exit 1） | 文件原封不动，**不再**谎报 `already up to date` |
| UTF-16LE（1254312） | `Error: client.js 不是 UTF-8 文本（检测到 utf16le BOM）…`（exit 1） | 文件原封不动，**不再**是 `missing marker for region lib/i18n` |

---

## 七、`.gitattributes` 覆盖范围（实测，更正评审建议 7）

命令：`git check-attr eol -- <全部 179 个跟踪文件>`，按值分组：

```
172  lf
  7  unspecified
```

已钉（172）：所有 `*.js`、`*.mjs`、`*.md`、`locale/*.json`、`client.js`、`.gitattributes`——注意 `*.js` 等不带斜杠的模式按 **basename 全仓**匹配，所以 `index.js`、`host/**`、`test/**`、`scripts/**` 全部在内。

**真正未钉的 7 个**：`.gitignore`、`cordis.patch.yml`、`icon.svg`、`package.json`、`package-lock.json`、`docs/guard-blocked.png`、`docs/input-colors.png`（后两个本身是 `-text` 二进制）。上一版写的「`index.js`、`host/**` 未覆盖」是错的，已按实测更正；是否把这些也钉住属于「半锁补成全锁」，另开卡。

---

## 八、`core.autocrlf` 两态验证（结论未变，本版复跑 C 组）

- A（`core.autocrlf=true`）：`git checkout -- client.js` → 636388 / cr=0 → `git status --porcelain client.js` 空 → 构建 `already up to date` → 状态仍空。
- B（`git -c core.autocrlf=false checkout -- client.js`）：同上，空 diff。
- C（老毛病复测）：手写 CRLF（651442 / cr=15054）→ `node scripts/build-client.mjs` → `client.js normalized to UTF-8 / LF` → 636388 / cr=0、hash `5fa1a745…`、`git status --porcelain client.js` 空。

（本机 `index.lock` 在会话工作区外，涉及 `git status` 刷新的步骤用提权跑；未改动任何全局配置。）

---

## 九、`npm test` 与基线 `b49b25c` 对比

| | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| 基线 `b49b25c` | 743 | 739 | 4 | 见下 |
| 本版（评审后） | 747 | 743 | 4 | **同名同数** |

失败集合（两边完全一致，既有失败，与本卡无关）：

1. `architecture: the documented L0 list matches the real core`
2. `client.js embeds an exact copy of host/esp-log.js`（真实漂移：`esp-log block is stale`，修它要改 `client.js` 内容，边界外）
3. `locale metadata is complete in English and Chinese and points at the detail document`
4. `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary`

新增 4 条（747 − 743 = 4），全部属于 `test/encoding.test.mjs`，全绿。

---

## 十、未覆盖 / 遗留

1. **UTF-16LE 的根因查不到**，且库内没有任何 UTF-16 字节证据（已被收敛，见 §2.1）。
2. 单 `\r`（CR-only）不在断言里：`\r\n` 配对断言抓不到单独的 CR；CR-only 的 `client.js` 会先被构建的 region 标记匹配失败拦住（会抛 `missing marker`，非编码提示）。极端场景，仅登记。
3. 用例 1 是**工作副本级**断言：`.gitattributes` 生效前就已检出的旧 CRLF 工作副本会先红一次（跑构建或 `git restore` 自愈），已写进 README 的指引。
4. `.gitattributes` 之外仍有 7 个未钉文件（§7），全仓 `* text=auto` 不做，另开卡。
5. 4 项基线失败原样留着，未修。
6. 未启动真实桌面端、未动 `host/` 逻辑、RPC/WS、面板。

---

## 十一、为什么不能用 `git restore` 回滚 `client.js`？——**本卡之后可以用了**

上一版引用了 `docs/ARCHITECTURE.md`（本地忽略文件）第 185 行「一个会咬人的坑」：

> `client.js` 是构建产物，工作副本应当保持 LF。如果为了回滚用了 `git restore`，git 会按 `core.autocrlf` 写成 CRLF……

那段描述的是**没有 `.gitattributes` 的时代**。本卡之后 `eol=lf` 已生效，`git restore -- client.js` 落盘就是 LF（评审 R4 与我 §8 的两态实测都是 636388 / cr=0），所以：

- **现在**：`git restore -- client.js` 是**首选**修复动作，尤其对构建修不了的 BOM / UTF-16。
- **历史上**：出现整文件噪声 diff 是因为当时没有这条规则；`docs/ARCHITECTURE.md` 那段已过期（该文件被 `.gitignore` 的 `/docs/*` 排除，不属本卡范围，另开卡）。
